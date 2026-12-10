/**
 * Journey Overview Report — one journey (an Outstation trip and its Return
 * Trips) from booking to profit, as a designed PDF (A4 portrait):
 *   cover (the route as it was run, loaded and empty; the result; where the
 *   hire went; loaded vs empty km; key facts; points to check) → the journey
 *   part by part (itinerary, the office's progress per trip, timeline) → km &
 *   odometer (the sheets around it, plan vs run) → each trip → profit & loss
 *   (waterfall, every part, by part) → documents (each trip's Invoice, CAB, DAB, LR).
 * Data: backend/journey_overview.py — the money is Journey Profitability's own.
 * The look: lib/overview-pdf-kit.ts (shared with the Trip Overview Report).
 */
import type { jsPDF } from "jspdf";
import type { JourneyOverview, JourneyOverviewLeg } from "@/types/journey-overview";
import type { TripOverview } from "@/types/trip-overview";
import { dmy } from "./report-pdf-kit";
import { C, TONE, COST_COLORS, TRIP_COLORS, SMALL_GAP_KM, overviewKit, rs, n0, pct, f, toDate, when, gap, days, type RGB, type Tone } from "./overview-pdf-kit";
import { addDocuments, dieselLitres, lifecycle, type OverviewDocsInput } from "./trip-overview-pdf";
import { trackExport } from "@/hooks/useActivityTracking";

// ============================================================== the journey's parts, in the order they were run
export type Part = {
  kind: "trip" | "empty" | "gap" | "home";
  key: string; label: string; from: string; to: string; km: number;
  /** The trip (a trip part), or the trip an empty run led to. */
  code: string | null; tripIndex: number;
  hire: number; tripExp: number; diesel: number | null; truck: number | null; final: number | null;
  leg?: JourneyOverviewLeg; note?: string;
};

/** The journey's parts as Journey Profitability splits its money: the run from
 *  the truck's last trip, then each trip with the empty run to its pickup just
 *  before it (on the sheet, or between sheets), then back to base. */
export function journeyParts(j: JourneyOverview): Part[] {
  const m = j.money;
  const out: Part[] = [];
  if (!m) {
    // No sheet yet: the plan only (km, no money).
    (j.plan?.legs ?? []).forEach((l, i) => {
      const t = j.trips.find((x) => x.trip.trip_id === l.code);
      if (l.kind === "trip" && t) {
        out.push({ kind: "trip", key: `t${i}`, label: t.trip.trip_id, from: t.trip.origin, to: t.trip.destination, km: l.km,
          code: t.trip.trip_id, tripIndex: j.trips.indexOf(t), hire: 0, tripExp: 0, diesel: null, truck: null, final: null });
      } else if (l.kind === "empty" && l.km > 0) {
        const prev = out[out.length - 1];
        const next = j.trips.find((x) => x.trip.trip_id === l.code && l.why == null);
        out.push({ kind: l.why ? "home" : "empty", key: `e${i}`, label: l.why ? "Back to base" : "Empty run",
          from: l.from || prev?.to || "", to: l.to || next?.trip.origin || (l.why ? j.head.origin : ""), km: l.km,
          code: l.why ? null : l.code, tripIndex: -1, hire: 0, tripExp: 0, diesel: null, truck: null, final: null });
      }
    });
    return out;
  }
  const gapPart = (g: JourneyOverview["money"] extends infer M ? M extends { gaps: (infer G)[] } ? G : never : never): Part => ({
    kind: "gap", key: `g${g.from_trip}-${g.to_trip}`, label: g.inside ? "Between sheets" : `Run from ${g.from_trip}`,
    from: g.from || `${g.from_trip}'s drop`, to: g.to || "", km: g.km, code: g.to_trip, tripIndex: -1,
    hire: 0, tripExp: 0, diesel: g.diesel, truck: g.truck_expenses, final: g.final_profit,
    note: `${g.from_trip} ended at ${n0(g.from_end_km)} km, ${g.to_trip} started at ${n0(g.to_start_km)} km: on no trip sheet.`,
  });
  // The sheet's empty running, by leg (each its share of the cost by km).
  const er = m.empty_run && m.empty_run.km > 0 ? m.empty_run : null;
  const legs = er?.legs?.length ? er.legs : er ? [{ from: m.legs[m.legs.length - 1]?.to ?? "", to: "", km: er.km, before: null }] : [];
  const lk = legs.reduce((s, l) => s + l.km, 0) || 1;
  const share = (v: number | null, l: { km: number }) => (v == null ? null : (v * l.km) / lk);
  const emptyOf = (l: (typeof legs)[number], i: number): Part => ({
    kind: l.before ? "empty" : "home", key: `e${i}`, label: l.before ? "Empty run" : (l.to ? "Empty run" : "Back to base / not explained"),
    from: l.from, to: l.to || (l.before ? m.legs.find((x) => x.trip_code === l.before)?.from : m.closing?.to) || "", km: er ? (er.km * l.km) / lk : l.km, code: l.before, tripIndex: -1,
    hire: 0, tripExp: 0, diesel: share(er?.diesel ?? null, l), truck: share(er?.truck_expenses ?? null, l),
    final: share(er?.final_profit ?? null, l),
  });
  m.gaps.filter((g) => !g.inside).forEach((g) => out.push(gapPart(g)));
  m.legs.forEach((l, i) => {
    m.gaps.filter((g) => g.inside && g.to_trip === l.trip_code).forEach((g) => out.push(gapPart(g)));
    legs.forEach((e, ei) => { if (e.before === l.trip_code) out.push(emptyOf(e, ei)); });
    out.push({ kind: "trip", key: `t${l.trip_db_id}`, label: l.trip_code, from: l.from, to: l.to, km: l.km ?? 0, code: l.trip_code,
      tripIndex: i, hire: l.hire ?? 0, tripExp: l.trip_expenses ?? 0, diesel: l.diesel, truck: l.truck_expenses, final: l.final_profit, leg: l });
  });
  legs.forEach((e, ei) => { if (!e.before || !m.legs.some((l) => l.trip_code === e.before)) out.push(emptyOf(e, ei)); });
  return out;
}

const tripColor = (i: number): RGB => TRIP_COLORS[Math.max(0, i) % TRIP_COLORS.length];
const mix = (c: RGB, w: number): RGB => c.map((v) => Math.round(v + (255 - v) * w)) as RGB;

// ============================================================== points to check
type Point = { tone: Tone; title: string; text: string };
function pointsToCheck(j: JourneyOverview, parts: Part[]): Point[] {
  const out: Point[] = [];
  const m = j.money;
  if (m?.final_profit != null && m.final_profit < 0)
    out.push({ tone: "bad", title: "Loss-making journey", text: `It lost ${rs(-m.final_profit)} after every cost, empty runs included.` });
  for (const p of parts.filter((x) => x.kind === "trip" && x.final != null && x.final < 0))
    out.push({ tone: "warn", title: `${p.label} made a loss`, text: `${rs(-(p.final ?? 0))} on its own km, ${p.from} to ${p.to}.` });
  for (const fl of m?.flags ?? []) out.push({ tone: "warn", title: "To check", text: fl });
  const sheetKm = j.journey?.sheet_km ?? null;
  if (j.plan && sheetKm && j.plan.km > 0 && Math.abs(sheetKm - j.plan.km) / j.plan.km > 0.15)
    out.push({ tone: "warn", title: "Sheet km vs the plan", text: `The sheet ran ${n0(sheetKm)} km against ${n0(j.plan.km)} km planned (${pct(((sheetKm - j.plan.km) * 100) / j.plan.km)}).` });
  const emptyKm = parts.filter((p) => p.kind !== "trip").reduce((s, p) => s + p.km, 0);
  const allKm = parts.reduce((s, p) => s + p.km, 0);
  if (allKm > 0 && emptyKm / allKm > 0.25)
    out.push({ tone: "warn", title: "A lot of empty running", text: `${n0(emptyKm)} of ${n0(allKm)} km (${((emptyKm * 100) / allKm).toFixed(0)}%) ran with no load.` });
  const gin = parts.find((p) => p.kind === "gap" && !p.label.startsWith("Between"));
  if (gin && gin.km >= SMALL_GAP_KM)
    out.push({ tone: "info", title: "Km before the journey", text: `${n0(gin.km)} km to reach ${gin.to}, on no trip sheet: charged to this journey.` });
  for (const t of j.trips) {
    const v = t.verification, inv = t.invoice;
    if (t.trip.has_sheet && v.status !== "verified") out.push({ tone: v.status === "rejected" ? "bad" : "warn", title: `${t.trip.trip_id} not verified`, text: v.status === "rejected" ? `Sent back${v.rejection_reason ? `: ${v.rejection_reason}` : ""}.` : "Waiting for Accounts to verify the trip sheet." });
    if (inv.state === "pending" && v.status === "verified") {
      const d = days(v.decided_at, new Date().toISOString());
      if (d != null && d > 7) out.push({ tone: "warn", title: `${t.trip.trip_id} not invoiced`, text: `Verified ${Math.round(d)} days ago and still not invoiced.` });
    }
    if (t.in_trip.total_cost > 0) out.push({ tone: "info", title: `Repairs on ${t.trip.trip_id}`, text: `${t.in_trip.repair_count} in-trip repair(s) costing ${rs(t.in_trip.total_cost)}.` });
  }
  const sh = j.trips[0]?.fields.sheet;
  const bal = sh?.driver_balance != null ? f(sh.driver_balance) : 0;
  if (bal < 0) out.push({ tone: "info", title: "Driver settlement", text: `The driver holds ${rs(-bal)} more than earned.` });
  if (!j.head.is_journey) out.push({ tone: "grey", title: "No Return Load", text: `The truck came back empty${j.head.no_return_confirmed_by ? ` (confirmed by ${j.head.no_return_confirmed_by})` : ""}: the run back is part of this journey.` });
  return out;
}

// ============================================================== the PDF
/** docs: each trip's documents input, in the journey's order (null: leave the documents out). */
export async function buildJourneyOverviewPdf(j: JourneyOverview, docs: (OverviewDocsInput | null)[] | null,
  deliver?: (pdf: jsPDF, name: string) => void) {
  const { default: JsPDF } = await import("jspdf");
  const pdf: jsPDF = new JsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const code = j.head.trip_id;
  const k = overviewKit(pdf, `Journey Overview  |  ${code}`);
  const { W, M, FULL, BOTTOM, at, T, lines, fill, stroke, box, chip, dot, tick, arrow, dashed, room, section, sub, note, emptyState, banner, table, bars, tiles } = k;

  const m = j.money;
  const parts = journeyParts(j);
  const tripsParts = parts.filter((p) => p.kind === "trip");
  const emptyParts = parts.filter((p) => p.kind !== "trip");
  const loadedKm = tripsParts.reduce((s, p) => s + p.km, 0);
  const emptyKm = emptyParts.reduce((s, p) => s + p.km, 0);
  const allKm = loadedKm + emptyKm;
  const hire = m?.hire ?? 0;
  const tripExp = m?.trip_expenses ?? 0;
  const sumOf = (ps: Part[], g: (p: Part) => number | null) => ps.reduce((s, p) => s + (g(p) ?? 0), 0);
  const tripDiesel = sumOf(tripsParts, (p) => p.diesel);
  const tripTruck = sumOf(tripsParts, (p) => p.truck);
  const emptyCost = -sumOf(emptyParts, (p) => p.final);
  const final = m?.final_profit ?? null;
  const costs = tripExp + tripDiesel + tripTruck + emptyCost;
  const margin = final != null && hire > 0 ? (final * 100) / hire : null;
  const result = final == null ? null : final > 0 ? "Profit" : final < 0 ? "Loss" : "Break-even";
  const resTone: Tone = result === "Profit" ? "good" : result === "Loss" ? "bad" : "grey";
  const points = pointsToCheck(j, parts);
  const head = j.trips[0];
  const first = j.trips[0], last = j.trips[j.trips.length - 1];
  const steps = j.trips.map(lifecycle);
  const startDay = first.fields.trip.scheduled_date ? String(first.fields.trip.scheduled_date) : null;
  const endDay = steps[steps.length - 1][1].at;

  // ================================================== cover
  k.chrome();
  const HERO = 84;
  fill(C.brand); pdf.rect(0, 2.2, W, HERO, "F");
  // a soft second tone across the foot of the hero
  fill(C.brand2); pdf.rect(0, HERO - 10, W, 12.2, "F");
  T("JOURNEY OVERVIEW REPORT", M, 16, { size: 7.5, bold: true, color: C.brandSoft });
  T(`${code} ${j.head.is_journey ? "journey" : "trip"}`, M, 29, { size: 26, bold: true, color: C.white });
  const kind = j.head.is_journey ? `Outstation + ${j.trips.length - 1} Return Load${j.trips.length > 2 ? "s" : ""}` : "Outstation, no Return Load";
  T([kind, j.names.truck, j.drivers.join(", ") || "Driver not set"].filter(Boolean).join("   |   "), M, 36.5, { size: 9.5, bold: true, color: C.white, w: FULL });
  // trip chips
  let cx = M;
  j.trips.forEach((t, i) => {
    const c = tripColor(i);
    cx += chip(cx, 44, `${t.trip.trip_id}  ${t.trip.category === "RETURN TRIP" ? "Return" : "Outstation"}`, [C.white, c], 6.8) + 2;
  });

  // The route as it was run: loaded legs solid, empty runs dashed amber.
  const ry = 58;
  type Seg = { p: Part; w: number };
  const weight = (p: Part) => Math.max(Math.pow(Math.max(p.km, 1), 0.55), p.kind === "trip" ? 9 : 13);
  const segsRaw = parts.filter((p) => p.km > 0.5 || p.kind === "trip");
  const tw = segsRaw.reduce((s, p) => s + weight(p), 0) || 1;
  const usable = FULL - 8;
  const segs: Seg[] = segsRaw.map((p) => ({ p, w: (usable * weight(p)) / tw }));
  let sx = M + 4;
  const stops: { x: number; name: string; faded: boolean }[] = [];
  segs.forEach(({ p, w }, i) => {
    const x1 = sx, x2 = sx + w;
    if (i === 0) stops.push({ x: x1, name: p.from || "?", faded: p.kind === "gap" });
    if (p.kind === "trip") {
      stroke(mix(tripColor(p.tripIndex), 0.55), 1.6); pdf.line(x1, ry, x2, ry);
    } else {
      dashed(x1, ry, x2, ry, C.empty, 1.1, [1.6, 1.2]);
    }
    const label = p.kind === "trip" ? `${p.label}  ${n0(p.km)} km` : `${n0(p.km)} km empty`;
    const lw = k.width(label, 6, true) + 5;
    if (lw < w - 3) {
      const bg: RGB = p.kind === "trip" ? tripColor(p.tripIndex) : C.empty;
      fill(bg); pdf.roundedRect((x1 + x2) / 2 - lw / 2, ry - 2.8, lw, 5.6, 2.8, 2.8, "F");
      T(label, (x1 + x2) / 2, ry + 0.9, { size: 6, bold: true, color: C.white, align: "center" });
    } else {
      T(`${n0(p.km)} km${p.kind === "trip" ? "" : " empty"}`, (x1 + x2) / 2, ry - 3.6, { size: 5.8, bold: true, color: p.kind === "trip" ? C.white : [253, 186, 116], align: "center" });
    }
    stops.push({ x: x2, name: p.to || (p.kind === "home" ? "Base" : "?"), faded: false });
    sx = x2;
  });
  stops.forEach((s, i) => {
    const endStop = i === 0 || i === stops.length - 1;
    dot(s.x, ry, endStop ? 2.4 : 1.8, s.faded ? C.brandSoft : C.white, C.brand);
    // names alternate under the line so they don't run into each other
    const row = i % 2;
    const room2 = Math.min(i > 0 ? s.x - stops[i - 1].x : 60, i < stops.length - 1 ? stops[i + 1].x - s.x : 60) * 2 - 2;
    const align: "left" | "right" | "center" = i === 0 ? "left" : i === stops.length - 1 ? "right" : "center";
    const ax = i === 0 ? s.x - 2.4 : i === stops.length - 1 ? s.x + 2.4 : s.x;
    T(s.name, ax, ry + 7.5 + row * 4.2, { size: 6.8, bold: !s.faded, color: s.faded ? C.brandSoft : C.white, align, w: Math.max(20, Math.min(room2, 70)) });
  });
  // legend + dates in the foot band
  const fy = HERO - 3.2;
  stroke(mix(C.brand2, 0.55), 1.6); pdf.line(M, fy - 1, M + 7, fy - 1);
  T("loaded", M + 9, fy, { size: 6.3, color: C.white });
  dashed(M + 22, fy - 1, M + 29, fy - 1, C.empty, 1.1, [1.6, 1.2]);
  T("empty (no load)", M + 31, fy, { size: 6.3, color: C.white });
  const dates = [startDay && `Scheduled ${dmy(startDay)}`, endDay && `last trip completed ${dmy(endDay)}`].filter(Boolean).join("   ->   ");
  T(dates, W - M, fy, { size: 6.6, color: C.brandSoft, align: "right" });

  at.y = HERO + 8;
  // Result card
  const rh = 30;
  const [rfg, rbg] = TONE[resTone];
  box(M, at.y, FULL, rh, rbg);
  fill(rfg); pdf.roundedRect(M, at.y, 3, rh, 1.5, 1.5, "F");
  T(result ? `THIS JOURNEY MADE A ${result.toUpperCase()}` : "RESULT NOT JUDGED YET", M + 8, at.y + 8, { size: 7.5, bold: true, color: rfg });
  T(final != null ? rs(final, 2) : "Not costed yet", M + 8, at.y + 19, { size: final != null ? 22 : 17, bold: true, color: rfg });
  T(final != null ? (margin != null ? `${margin.toFixed(1)}% of ${rs(hire)} hire kept, after every cost and empty run` : "")
    : m ? (m.flags[0] ?? "A trip's running cost isn't set up yet.") : "No trip sheet yet: the km below are the plan.",
    M + 8, at.y + 25.5, { size: 7.5, color: rfg, w: 98 });
  if (m && allKm > 0) {
    const bx = M + 112, bw = (FULL - 116) / 3;
    const per: [string, string][] = [["HIRE", rs(hire)], ["ALL COSTS", rs(costs)], ["KM RUN", `${n0(allKm)} km`]];
    per.forEach(([l, v], i) => {
      const x = bx + i * (bw + 2);
      box(x, at.y + 5, bw, rh - 10, C.white);
      T(l, x + bw / 2, at.y + 11, { size: 5.8, bold: true, color: C.muted, align: "center" });
      T(v, x + bw / 2, at.y + 18.5, { size: 8.5, bold: true, color: C.ink, align: "center", w: bw - 2 });
    });
    T("empty runs included", bx + (FULL - 116) / 2, at.y + rh - 2.2, { size: 5.6, color: rfg, align: "center" });
  }
  at.y += rh + 6;

  // Where the hire went
  const moneyLines = [
    { label: "Trip expenses", amount: tripExp, c: COST_COLORS[0] },
    { label: "Diesel", amount: tripDiesel, c: COST_COLORS[1] },
    { label: "Truck running", amount: tripTruck, c: COST_COLORS[4] },
    { label: "Empty runs", amount: emptyCost, c: C.empty },
  ].filter((l) => l.amount > 0.5);
  if (m && hire > 0) {
    T("WHERE THE HIRE WENT", M, at.y + 2, { size: 7.5, bold: true, color: C.brand });
    T(`Hire ${rs(hire)}   |   Costs ${rs(costs)}`, W - M, at.y + 2, { size: 7.5, color: C.muted, align: "right" });
    at.y += 5;
    const base = Math.max(hire, costs), bh = 8;
    let x = M;
    fill(C.greyTint); pdf.roundedRect(M, at.y, FULL, bh, 2, 2, "F");
    moneyLines.forEach((l) => {
      const w = (FULL * l.amount) / base;
      fill(l.c); pdf.rect(x, at.y, w, bh, "F");
      if (w > 16) T(rs(l.amount), x + w / 2, at.y + 5.3, { size: 5.8, bold: true, color: C.white, align: "center", w: w - 2 });
      x += w;
    });
    if (final != null && final > 0) {
      const w = (FULL * final) / base;
      fill(C.good); pdf.rect(x, at.y, w, bh, "F");
      if (w > 16) T(rs(final), x + w / 2, at.y + 5.3, { size: 5.8, bold: true, color: C.white, align: "center", w: w - 2 });
    }
    if (costs > hire) {
      const hx = M + (FULL * hire) / base;
      stroke(C.bad, 0.6); pdf.line(hx, at.y - 1.5, hx, at.y + bh + 1.5);
      T("HIRE ENDS", hx - 1.2, at.y + 5.3, { size: 5.5, bold: true, color: C.white, align: "right" });
    }
    at.y += bh + 4;
    let lx = M;
    [...moneyLines, ...(final != null && final > 0 ? [{ label: "Profit", amount: final, c: C.good }] : [])].forEach((g) => {
      const sh = (g.amount * 100) / hire;
      const label = `${g.label} ${sh < 1 ? "<1" : Math.round(sh)}%`;
      const lw = k.width(label, 6.8) + 7;
      fill(g.c); pdf.roundedRect(lx, at.y - 2.3, 2.6, 2.6, 0.6, 0.6, "F");
      T(label, lx + 3.8, at.y, { size: 6.8, color: C.body });
      lx += lw + 2;
    });
    at.y += 7;
  }

  // Loaded vs empty km
  if (allKm > 0) {
    T(m ? "WHERE THE KM WENT" : "THE KM PLANNED", M, at.y + 2, { size: 7.5, bold: true, color: C.brand });
    T(`${n0(loadedKm)} km loaded   |   ${n0(emptyKm)} km empty (${((emptyKm * 100) / allKm).toFixed(0)}%)`, W - M, at.y + 2, { size: 7.5, color: C.muted, align: "right" });
    at.y += 5;
    const bh = 8;
    let x = M;
    fill(C.greyTint); pdf.roundedRect(M, at.y, FULL, bh, 2, 2, "F");
    parts.filter((p) => p.km > 0).forEach((p) => {
      const w = (FULL * p.km) / allKm;
      fill(p.kind === "trip" ? tripColor(p.tripIndex) : C.empty); pdf.rect(x, at.y, w, bh, "F");
      if (p.kind !== "trip") { stroke(C.white, 0.15); for (let hx = x + 1.5; hx < x + w; hx += 2) pdf.line(hx, at.y + bh, Math.min(hx + 2, x + w), at.y); }
      const label = p.kind === "trip" ? `${p.label} ${n0(p.km)}` : `${n0(p.km)}`;
      if (k.width(label, 5.8, true) + 2 < w) T(label, x + w / 2, at.y + 5.3, { size: 5.8, bold: true, color: C.white, align: "center" });
      stroke(C.white, 0.4); pdf.line(x + w, at.y, x + w, at.y + bh);
      x += w;
    });
    at.y += bh + 7;
  }

  // Key facts
  const tr = j.truck;
  const sheetKm = j.journey?.sheet_km ?? (f(head.fields.sheet?.total_km) || null);
  const invoiced = j.trips.filter((t) => t.invoice.state === "invoiced").length;
  const verified = j.trips.filter((t) => t.verification.status === "verified").length;
  const facts: [string, string, Tone?][] = [
    ["Truck", [j.names.truck, tr ? [tr.make, tr.model].filter((x) => x && String(x).toLowerCase() !== "nan").join(" ") : ""].filter(Boolean).join("  |  ") || "-"],
    ["Driver", j.drivers.join(", ") || "-"],
    ["Customers", [...new Set(j.customers.filter(Boolean))].join(", ") || "-"],
    ["Trip sheet", head.fields.sheet ? `${String(head.fields.sheet.trip_sheet_no ?? "") || "-"}  |  ${n0(f(head.fields.sheet.total_km))} km` : "Not entered yet"],
    ["Planned vs on the sheet", `${j.plan ? `${n0(j.plan.km)} km` : "-"}  vs  ${sheetKm ? `${n0(sheetKm)} km` : "-"}`],
    ["Verified  |  Invoiced", `${verified} of ${j.trips.length}  |  ${invoiced} of ${j.trips.length}`,
      verified === j.trips.length && invoiced === j.trips.length ? "good" : "warn"],
  ];
  const fw = (FULL - 6) / 3;
  facts.forEach(([l, v, tone], i) => {
    const x = M + (i % 3) * (fw + 3), fy = at.y + Math.floor(i / 3) * 13;
    box(x, fy, fw, 11, tone ? TONE[tone][1] : C.soft);
    T(l.toUpperCase(), x + 3, fy + 4.2, { size: 5.8, bold: true, color: tone ? TONE[tone][0] : C.muted });
    T(v, x + 3, fy + 8.6, { size: 8, bold: true, color: C.ink, w: fw - 6 });
  });
  at.y += 29;

  // Points to check
  if (at.y < BOTTOM - 20) {
    T("POINTS TO CHECK", M, at.y + 2, { size: 7.5, bold: true, color: C.brand });
    at.y += 5.5;
    if (!points.length) {
      box(M, at.y, FULL, 10.5, C.goodTint);
      T("Nothing unusual: km, money and paperwork all look normal for this journey.", M + 4, at.y + 6.5, { size: 7.8, bold: true, color: C.good });
    } else {
      const pw = (FULL - 3) / 2;
      const fits = Math.max(1, Math.floor((BOTTOM - at.y + 1.5) / 12)) * 2;
      const shown = points.slice(0, fits);
      shown.forEach((p, i) => {
        const x = M + (i % 2) * (pw + 3), py = at.y + Math.floor(i / 2) * 12;
        const [fg, bg] = TONE[p.tone];
        box(x, py, pw, 10.5, bg);
        fill(fg); pdf.roundedRect(x, py, 1.6, 10.5, 0.8, 0.8, "F");
        T(p.title, x + 4, py + 4.2, { size: 7.3, bold: true, color: fg, w: pw - 6 });
        T(p.text, x + 4, py + 8.3, { size: 6.6, color: C.body, w: pw - 6 });
      });
      if (points.length > shown.length) T(`+ ${points.length - shown.length} more in the sections that follow`, W - M, BOTTOM - 1, { size: 6.5, color: C.muted, align: "right" });
    }
  }

  // ================================================== 1 part by part
  section("The journey, part by part", "Every leg in the order the truck ran it: each trip with its own money, and each empty run with what it cost.");
  parts.forEach((p, i) => {
    const isTrip = p.kind === "trip";
    const h = isTrip ? 21 : 12;
    room(h + 3);
    const y0 = at.y;
    const c = isTrip ? tripColor(p.tripIndex) : C.empty;
    // the rail joining the parts
    if (i < parts.length - 1) { stroke(C.line, 0.8); pdf.line(M + 4, y0 + h / 2, M + 4, y0 + h + 3 + (parts[i + 1].kind === "trip" ? 10.5 : 6)); }
    if (isTrip) {
      dot(M + 4, y0 + h / 2, 3.2, c, C.white);
      T(String(p.tripIndex + 1), M + 4, y0 + h / 2 + 1.2, { size: 7, bold: true, color: C.white, align: "center" });
      box(M + 10, y0, FULL - 10, h, C.white, C.line);
      fill(c); pdf.roundedRect(M + 10, y0, 1.8, h, 0.9, 0.9, "F");
      const t = j.trips[p.tripIndex];
      T(p.label, M + 15, y0 + 6, { size: 10, bold: true, color: c });
      const lw = k.width(p.label, 10, true);
      chip(M + 17 + lw, y0 + 5.6, t?.trip.category === "RETURN TRIP" ? "Return Load" : "Outstation", [c, mix(c, 0.85)], 6);
      T(`${p.from}  ->  ${p.to}`, M + 15, y0 + 11.5, { size: 8.5, bold: true, color: C.ink, w: 92 });
      T([p.leg?.customer_name || t?.names.customer, p.leg?.trip_date ? `completed ${dmy(p.leg.trip_date)}` : ""].filter(Boolean).join("   |   "),
        M + 15, y0 + 16.5, { size: 6.8, color: C.muted, w: 92 });
      const cols: [string, string, RGB?][] = [
        ["KM", `${n0(p.km)}${p.leg?.km_source && p.leg.km_source !== "approx" ? "*" : ""}`],
        ["HIRE", rs(p.hire)],
        ["COSTS", rs(p.tripExp + (p.diesel ?? 0) + (p.truck ?? 0))],
        ["PROFIT", p.final != null ? rs(p.final) : "-", p.final == null ? C.muted : p.final >= 0 ? C.good : C.bad],
      ];
      const cw = 19;
      cols.forEach(([l, v, col], ci) => {
        const x = W - M - 4 - (cols.length - ci) * cw + cw;
        T(l, x, y0 + 7.5, { size: 5.6, bold: true, color: C.muted, align: "right" });
        T(v, x, y0 + 13, { size: ci === 3 ? 9 : 8, bold: true, color: col ?? C.ink, align: "right", w: cw });
      });
    } else {
      dot(M + 4, y0 + h / 2, 2, C.empty, C.white);
      box(M + 10, y0, FULL - 10, h, C.emptyTint);
      dashed(M + 10.9, y0 + 1, M + 10.9, y0 + h - 1, C.empty, 0.9, [1.2, 0.9]);
      T(p.label.toUpperCase(), M + 15, y0 + 5, { size: 6, bold: true, color: C.empty });
      T(`${p.from || "?"}  ->  ${p.to || "back to base / not explained"}${p.code ? `   (to ${p.code}'s pickup)` : ""}`, M + 15, y0 + 9.4, { size: 8, bold: true, color: C.ink, w: 110 });
      T(`${n0(p.km)} km empty`, W - M - 4 - 38, y0 + 7.6, { size: 8, bold: true, color: C.empty, align: "right" });
      T(p.final != null ? rs(p.final) : "-", W - M - 4, y0 + 7.6, { size: 9, bold: true, color: C.bad, align: "right" });
    }
    at.y += h + 3;
  });
  if (parts.some((p) => p.leg?.km_source && p.leg.km_source !== "approx")) note("* km from the route or the trip sheet (the trip has no Approx KM).");
  if (m && final != null) {
    room(12);
    box(M + 10, at.y, FULL - 10, 10, TONE[resTone][1]);
    T("THE JOURNEY", M + 15, at.y + 6.4, { size: 7, bold: true, color: TONE[resTone][0] });
    T(`${n0(allKm)} km   |   hire ${rs(hire)}   |   costs ${rs(costs)}`, M + 42, at.y + 6.4, { size: 7.5, color: C.body });
    T(rs(final), W - M - 4, at.y + 6.6, { size: 10, bold: true, color: TONE[resTone][0], align: "right" });
    at.y += 14;
  }

  // The office's progress, trip by trip
  sub("How each trip moved through the office");
  const labels = steps[0].map((s) => s.label.replace("Invoice waived", "Invoiced").replace("No invoice needed", "Invoiced"));
  room(12 + j.trips.length * 10);
  const nameW = 26, colW = (FULL - nameW) / labels.length;
  labels.forEach((l, i) => {
    lines(l, colW - 2, 6.2, true).slice(0, 2).forEach((t, li) => T(t, M + nameW + colW * i + colW / 2, at.y + 2 + li * 2.8, { size: 6.2, bold: true, color: C.muted, align: "center" }));
  });
  at.y += 8;
  j.trips.forEach((t, ti) => {
    const st = steps[ti];
    const c = tripColor(ti);
    if (ti % 2 === 0) { fill(C.soft); pdf.rect(M, at.y - 1, FULL, 10, "F"); }
    T(t.trip.trip_id, M + 2, at.y + 4.8, { size: 7.8, bold: true, color: c });
    const y0 = at.y + 3.8;
    const lastDone = st.map((s) => s.done).lastIndexOf(true);
    const x0 = M + nameW + colW / 2;
    stroke(C.line, 0.7); pdf.line(x0, y0, x0 + colW * (st.length - 1), y0);
    if (lastDone > 0) { stroke(C.good, 0.7); pdf.line(x0, y0, x0 + colW * lastDone, y0); }
    st.forEach((s, i) => {
      const x = x0 + colW * i;
      if (s.done) { dot(x, y0, 2, C.good, C.white); tick(x, y0); } else dot(x, y0, 2, C.white, C.faint);
      T(s.at ? dmy(s.at).slice(0, 5) : s.done ? "-" : "", x, y0 + 5, { size: 5.4, color: C.muted, align: "center" });
    });
    at.y += 10;
  });
  at.y += 3;

  // Timeline, all trips together
  const nEv = j.trips.reduce((s, t) => s + t.timeline.length, 0);
  sub("Timeline", C.brand, `${nEv} event${nEv === 1 ? "" : "s"}`);
  const tl = j.trips.flatMap((t, ti) => t.timeline.map((e) => ({ e, ti, code: t.trip.trip_id })))
    .sort((a, b) => (toDate(a.e.at)?.getTime() ?? 0) - (toDate(b.e.at)?.getTime() ?? 0));
  if (!tl.length) emptyState("Nothing recorded (older trips, saved before the app kept a history).");
  let lastDay = "";
  tl.forEach(({ e, ti, code: c2 }) => {
    const w = when(e.at);
    const day = e.at ? w.slice(0, 10) : "-";
    if (day !== lastDay) {
      room(14);
      at.y += lastDay ? 2 : 0;
      T(day, M, at.y + 3, { size: 7.5, bold: true, color: C.brand });
      stroke(C.line); pdf.line(M + 20, at.y + 2, W - M, at.y + 2);
      at.y += 6;
      lastDay = day;
    } else room(5.6);
    const tone: Tone = e.what.includes("Rejected") ? "bad" : e.what.includes("Confirmed") || e.what.startsWith("Invoice") ? "good"
      : e.kind === "audit" ? "warn" : e.kind === "work" ? "info" : "brand";
    T(e.at && w.length > 10 ? w.slice(11) : "", M + 2, at.y + 3, { size: 6.8, color: C.muted });
    dot(M + 14, at.y + 2, 1.3, TONE[tone][0]);
    const cw2 = chip(M + 18, at.y + 3.1, c2, [C.white, tripColor(ti)], 5.6);
    T(e.what, M + 20 + cw2, at.y + 3, { size: 7.5, bold: true, color: C.ink, w: 62 });
    const extra = e.changes.length ? `${e.changes.length} field${e.changes.length > 1 ? "s" : ""} changed` : e.remark ?? "";
    T(`${e.who}${e.role ? ` (${e.role})` : ""}${extra ? `  |  ${extra}` : ""}`, W - M, at.y + 3, { size: 6.6, color: C.muted, align: "right", w: 78 });
    at.y += 5.4;
  });

  // ================================================== 2 km & odometer
  section("Km & odometer", "Where the journey sits on the truck's odometer, the km planned against the km run, and every empty km.", true, 90);
  sub("The truck's odometer");
  const hs = head.fields.sheet;
  if (hs && f(hs.start_km) > 0) {
    room(36);
    const yy = at.y + 12;
    const segs2: { label: string; from: number; to: number; route: string; me: boolean }[] = [];
    if (j.before) segs2.push({ label: `Before: ${j.before.trip_id}`, from: j.before.start_km, to: j.before.end_km, route: `${j.before.origin} - ${j.before.destination}`, me: false });
    segs2.push({ label: j.head.is_journey ? `This journey (${j.trips.length} trips, one sheet)` : `This trip: ${code}`, from: f(hs.start_km), to: f(hs.end_km),
      route: [first.trip.origin, ...j.trips.map((t) => t.trip.destination)].join(" - "), me: true });
    if (j.after) segs2.push({ label: `After: ${j.after.trip_id}`, from: j.after.start_km, to: j.after.end_km, route: `${j.after.origin} - ${j.after.destination}`, me: false });
    const n = segs2.length, gapW = n === 3 ? 18 : 24;
    const meW = n === 1 ? FULL : n === 3 ? FULL * 0.38 : FULL * 0.46;
    const otherW = n === 1 ? 0 : (FULL - meW - gapW * (n - 1)) / (n - 1);
    let x = M;
    segs2.forEach((s, i) => {
      const w = s.me ? meW : otherW;
      box(x, yy - 5, w, 10, s.me ? C.brand : C.greyTint);
      T(s.label, x + w / 2, yy - 7.5, { size: 7.3, bold: true, color: s.me ? C.brand : C.muted, align: "center", w });
      T(`${n0(s.from)}  to  ${n0(s.to)}`, x + w / 2, yy + 1.2, { size: s.me ? 7.8 : 6.8, bold: true, color: s.me ? C.white : C.grey, align: "center", w: w - 3 });
      T(`${n0(s.to - s.from)} km  |  ${s.route}`, x + w / 2, yy + 9.5, { size: 6.3, color: C.muted, align: "center", w: w + 2 });
      if (i < n - 1) {
        const gkm = segs2[i + 1].from - s.to;
        const gc = gkm < 0 ? C.bad : gkm >= SMALL_GAP_KM ? C.empty : C.good;
        arrow(x + w + 2, yy, x + w + gapW - 2, gc, 0.6);
        T(gkm === 0 ? "no gap" : `${gkm > 0 ? "+" : ""}${n0(gkm)} km`, x + w + gapW / 2, yy - 2.2, { size: 6.5, bold: true, color: gc, align: "center" });
      }
      x += w + gapW;
    });
    at.y = yy + 15;
    note("\"No gap\": the odometer carries straight on. A + gap is km run between two sheets, on no sheet: the gap before the journey is charged to it (the run to its pickup).");
  } else {
    emptyState("The journey's trip sheet isn't entered yet.");
  }

  sub("Planned against run, leg by leg");
  const planFor = (p: Part): number | null => {
    if (!j.plan) return null;
    if (p.kind === "trip") return j.plan.legs.find((l) => l.kind === "trip" && l.code === p.code)?.km ?? null;
    if (p.kind === "empty") return j.plan.legs.find((l) => l.kind === "empty" && l.code === p.code && !l.why)?.km ?? null;
    if (p.kind === "home") return j.plan.legs.find((l) => l.kind === "empty" && l.why)?.km ?? null;
    return null;
  };
  table(parts, [
    { h: "Part", w: 30, v: (p) => (p.kind === "trip" ? p.label : p.label), b: (p) => p.kind === "trip",
      c: (p) => (p.kind === "trip" ? tripColor(p.tripIndex) : C.empty), bg: (p) => (p.kind === "trip" ? undefined : C.emptyTint) },
    { h: "From -> To", w: 62, v: (p) => `${p.from || "?"} -> ${p.to || "back to base / not explained"}` },
    { h: "Planned", w: 16, a: "right", v: (p) => { const x = planFor(p); return x != null ? n0(x) : "-"; } },
    { h: "Charged", w: 16, a: "right", v: (p) => n0(p.km), b: () => true },
    { h: "Where from", w: 30, v: (p) => (p.kind === "gap" ? "odometer gap" : p.kind === "trip"
      ? ({ approx: "Approx KM", route: "route km", sheet: "trip sheet km" } as Record<string, string>)[p.leg?.km_source ?? ""] ?? "-" : "sheet beyond trips"),
      c: () => C.muted },
  ], ["Total", "", j.plan ? n0(j.plan.km) : "-", n0(allKm), ""]);
  bars([
    { label: "Planned (Assign Trip)", value: j.plan?.km ?? null, color: C.info, text: j.plan ? `${n0(j.plan.km)} km` : "-" },
    { label: "On the trip sheet", value: sheetKm, color: C.brand, text: sheetKm ? `${n0(sheetKm)} km` : "-" },
    { label: "Charged, empty included", value: allKm || null, color: C.good, text: `${n0(allKm)} km` },
    { label: "Of which empty", value: emptyKm || null, color: C.empty, text: `${n0(emptyKm)} km` },
  ]);
  if (j.plan?.home_unknown) note("The run back to base isn't measured yet, so the plan leaves it out.", C.warn);
  for (const p of parts.filter((x) => x.kind === "gap" && x.note)) note(p.note!, C.body);

  // ================================================== 3 each trip
  section("Each trip", "Each trip's own figures and paperwork. Its full detail (every field, who changed it) is in its own Trip Overview Report.");
  j.trips.forEach((t, ti) => tripBlock(t, ti));

  function tripBlock(t: TripOverview, ti: number) {
    const c = tripColor(ti);
    const leg = m?.legs.find((l) => l.trip_db_id === t.trip.id);
    room(80);
    // band
    box(M, at.y, FULL, 12, mix(c, 0.88));
    fill(c); pdf.roundedRect(M, at.y, 2, 12, 1, 1, "F");
    T(t.trip.trip_id, M + 5, at.y + 7.8, { size: 12, bold: true, color: c });
    const lw = k.width(t.trip.trip_id, 12, true);
    T(`${t.trip.category === "RETURN TRIP" ? "Return Load" : "Outstation"}   |   ${t.trip.origin} -> ${t.trip.destination}`, M + 8 + lw, at.y + 7.6, { size: 8.5, bold: true, color: C.ink, w: FULL - lw - 50 });
    T(t.names.customer || "-", W - M - 4, at.y + 7.6, { size: 7.5, color: C.body, align: "right", w: 48 });
    at.y += 15;
    const fp = leg?.final_profit ?? null;
    tiles([
      { label: "Hire", value: leg?.hire != null ? rs(leg.hire) : "-", tone: "brand", hint: leg?.commission ? `after ${rs(leg.commission)} commission` : undefined },
      { label: "Trip expenses", value: leg?.trip_expenses != null ? rs(leg.trip_expenses) : "-" },
      { label: "Km charged", value: leg?.km != null ? `${n0(leg.km)} km` : "-", hint: leg?.km_source ? `from ${({ approx: "Approx KM", route: "the route", sheet: "the sheet" } as Record<string, string>)[leg.km_source] ?? leg.km_source}` : undefined },
      { label: fp == null ? "Profit" : fp >= 0 ? "Profit" : "Loss", value: fp != null ? rs(fp, 2) : "-", tone: fp == null ? undefined : fp >= 0 ? "good" : "bad",
        hint: leg?.diesel != null ? `after ${rs((leg.diesel ?? 0) + (leg.truck_expenses ?? 0))} running cost` : undefined },
    ], 17);
    // paperwork in two columns
    const st = lifecycle(t);
    const v = t.verification, inv = t.invoice, it = t.in_trip, h = t.sheet_handover;
    const rows: [string, string, Tone?][] = [
      ["Booked", `${when(t.booking.created_at)}${t.booking.created_by ? ` by ${t.booking.created_by}` : ""}`],
      ["Booking ref  |  Container", `${String(t.fields.trip.booking_reference_no ?? "") || "-"}  |  ${String(t.fields.trip.container_number ?? "") || "-"}`],
      ["Completed", st[1].at ? dmy(st[1].at) : "Not yet", st[1].done ? undefined : "warn"],
      ["Trip sheet", t.trip.has_sheet ? `${String(t.fields.sheet?.trip_sheet_no ?? "") || "Entered"}${h.received ? `, received by ${h.received_by ?? "-"}` : ""}` : "Not entered yet", t.trip.has_sheet ? undefined : "warn"],
      ["Verification", v.status === "verified" ? `Verified${v.decided_by ? ` by ${v.decided_by}` : ""}${v.decided_at ? `, ${dmy(v.decided_at)}` : ""}` : v.status === "rejected" ? `Sent back${v.rejection_reason ? `: ${v.rejection_reason}` : ""}` : "Waiting",
        v.status === "verified" ? "good" : v.status === "rejected" ? "bad" : "warn"],
      ["Invoice", inv.state === "invoiced" ? `${inv.invoice_no ?? ""}${inv.amount ? `  |  ${rs(inv.amount)}` : ""}${inv.is_combined ? " (combined)" : ""}` : inv.state === "waived" ? `Waived: ${inv.waived_reason ?? "-"}` : inv.state === "not_required" ? "Not needed" : "Not invoiced yet",
        inv.state === "invoiced" || inv.state === "not_required" ? "good" : "warn"],
      ["In-trip repairs", it.repair_count ? `${it.repair_count} repair(s), ${rs(it.total_cost)}` : it.status === "none" ? "None" : "Not checked yet"],
      ["Empty run before it", leg?.empty_km_before ? `${n0(leg.empty_km_before)} km (Assign Trip)` : ti === 0 ? "-" : "None (picked up at the drop)"],
    ];
    const colW2 = (FULL - 3) / 2;
    rows.forEach(([l, val, tone], i) => {
      const x = M + (i % 2) * (colW2 + 3), yy = at.y + Math.floor(i / 2) * 10;
      box(x, yy, colW2, 8.6, tone ? TONE[tone][1] : C.soft);
      T(l.toUpperCase(), x + 3, yy + 3.4, { size: 5.5, bold: true, color: tone ? TONE[tone][0] : C.muted });
      T(val, x + 3, yy + 7, { size: 7.4, bold: true, color: C.ink, w: colW2 - 6 });
    });
    at.y += Math.ceil(rows.length / 2) * 10 + 2;
    // what the sheet spent
    const ex = (leg?.expense_lines ?? []).filter((x) => x.amount > 0).sort((a, b) => b.amount - a.amount);
    if (ex.length) {
      sub("Trip expenses", C.muted, rs(leg?.trip_expenses ?? 0));
      bars(ex.slice(0, 6).map((x, i) => ({ label: x.label, value: x.amount, color: COST_COLORS[i % COST_COLORS.length], text: rs(x.amount) })));
    }
    // The journey's sheet: diesel and the driver's settlement (on the Outstation trip's sheet).
    if (ti === 0 && t.fields.sheet) {
      const s = t.fields.sheet;
      const litres = dieselLitres(t);
      const skm = f(s.total_km);
      tiles([
        { label: "Sheet km (whole journey)", value: skm ? `${n0(skm)} km` : "-", hint: `${n0(f(s.start_km))} to ${n0(f(s.end_km))}` },
        litres ? { label: "Diesel filled", value: `${n0(litres, 1)} L`, hint: s.diesel_total ? rs(f(s.diesel_total)) : undefined }
          : { label: "Diesel cost (from km)", value: rs(m?.diesel ?? null), hint: "no fuel entered on the sheet" },
        litres ? { label: "Mileage", value: skm ? `${(skm / litres).toFixed(2)} km/L` : "-" }
          : { label: "Loaded / empty km", value: `${n0(loadedKm)} / ${n0(emptyKm)}`, hint: "empty runs included" },
        { label: "Driver balance", value: s.driver_balance != null && s.driver_balance !== "" ? rs(f(s.driver_balance), 2) : "-",
          tone: f(s.driver_balance) < 0 ? "warn" : undefined, hint: f(s.driver_balance) < 0 ? "the driver holds more than earned" : f(s.driver_balance) > 0 ? "owed to the driver" : undefined },
      ], 17);
    } else if (ti > 0 && !f(t.fields.sheet?.total_km)) {
      note(`Its km are on ${code}'s trip sheet (the whole journey).`);
    }
    at.y += 4;
  }

  // ================================================== 4 profit & loss
  section("Profit & Loss", "How the hire turned into profit across the journey: the trips' own costs, then every empty run.", true, 90);
  if (!m) {
    emptyState("No trip sheet yet, so the journey can't be costed.");
  } else {
    tiles([
      { label: "Hire", value: rs(hire), tone: "brand", hint: `${tripsParts.length} trip${tripsParts.length > 1 ? "s" : ""}` },
      { label: "Total costs", value: rs(costs), hint: allKm ? `over ${n0(allKm)} km, empty included` : undefined },
      { label: result ?? "Result", value: final != null ? rs(final, 2) : "-", tone: resTone },
      { label: "Margin", value: margin != null ? `${margin.toFixed(1)}%` : "-", tone: resTone, hint: "of the hire" },
    ]);
    if (final == null) {
      banner("A trip's running cost isn't set up (no diesel rate, or a sheet with no km), so there's no final profit yet.", "warn");
    } else {
      sub("From hire to profit");
      type St = { l: string; v: number; kind: "up" | "down" | "end"; c: RGB };
      const st: St[] = [{ l: "Hire", v: hire, kind: "up", c: C.brand },
        ...moneyLines.map((l) => ({ l: l.label, v: -l.amount, kind: "down" as const, c: l.c })),
        { l: result ?? "Result", v: final, kind: "end", c: final >= 0 ? C.good : C.bad }];
      const ch = 46;
      room(ch + 16);
      const top = at.y + 5, baseY = top + ch;
      const maxV = Math.max(hire, costs, 1), minV = Math.min(0, final);
      const scale = ch / (maxV - minV);
      const zeroY = top + maxV * scale;
      const cw = FULL / st.length;
      stroke(C.line, 0.3); pdf.line(M, zeroY, W - M, zeroY);
      let run = 0;
      st.forEach((s, i) => {
        const x = M + i * cw + cw * 0.18, bw = cw * 0.64;
        let from = 0, to = s.v;
        if (s.kind === "up") run = s.v;
        else if (s.kind === "down") { from = run; to = run + s.v; run = to; }
        const yA = zeroY - from * scale, yB = zeroY - to * scale;
        fill(s.c); pdf.roundedRect(x, Math.min(yA, yB), bw, Math.max(0.6, Math.abs(yA - yB)), 0.8, 0.8, "F");
        if (s.l === "Empty runs") { stroke(C.white, 0.2); for (let hy = Math.min(yA, yB) + 2; hy < Math.max(yA, yB); hy += 2.2) pdf.line(x, hy, x + bw, hy - 1.6); }
        if (s.kind !== "end" && i < st.length - 1) dashed(x + bw, yB, x + cw, yB, C.faint);
        T(s.kind === "down" ? `-${n0(Math.abs(s.v))}` : n0(s.v), x + bw / 2, Math.min(yA, yB) - 1.5, { size: 6.6, bold: true, color: s.kind === "down" ? C.body : s.c, align: "center" });
        T(s.l, x + bw / 2, Math.max(baseY, zeroY) + 5, { size: 6.8, bold: s.kind !== "down", color: C.body, align: "center", w: cw - 1 });
      });
      at.y = Math.max(baseY, zeroY) + 10;
    }

    room(60);
    sub("Every part");
    table(parts, [
      { h: "Part", w: 28, v: (p) => p.label, b: (p) => p.kind === "trip", c: (p) => (p.kind === "trip" ? tripColor(p.tripIndex) : C.empty),
        bg: (p) => (p.kind === "trip" ? undefined : C.emptyTint) },
      { h: "From -> To", w: 46, v: (p) => `${p.from || "?"} -> ${p.to || "base / not explained"}` },
      { h: "Km", w: 11, a: "right", v: (p) => n0(p.km) },
      { h: "Hire", w: 18, a: "right", v: (p) => (p.hire ? rs(p.hire) : "-") },
      { h: "Trip exp.", w: 16, a: "right", v: (p) => (p.tripExp ? rs(p.tripExp) : "-") },
      { h: "Diesel", w: 16, a: "right", v: (p) => rs(p.diesel) },
      { h: "Truck", w: 15, a: "right", v: (p) => rs(p.truck) },
      { h: "Profit", w: 19, a: "right", v: (p) => (p.final != null ? rs(p.final) : "-"), b: () => true,
        c: (p) => (p.final == null ? C.muted : p.final >= 0 ? C.good : C.bad) },
    ], ["Journey", "", n0(allKm), rs(hire), rs(tripExp), rs(m.diesel), rs(m.truck_expenses), final != null ? rs(final) : "-"], TONE[resTone][0]);

    // Profit by part: a bar each side of zero.
    sub("Profit by part");
    const maxAbs = Math.max(1, ...parts.map((p) => Math.abs(p.final ?? 0)));
    const lw = 46, mid = M + lw + (FULL - lw - 24) * 0.32, span = FULL - lw - 24;
    parts.forEach((p) => {
      room(7.5);
      T(p.kind === "trip" ? `${p.label}  ${p.from} - ${p.to}` : `${p.label === "Empty run" ? "Empty" : p.label}  ${n0(p.km)} km`, M, at.y + 3.6, { size: 7, bold: p.kind === "trip", color: p.kind === "trip" ? tripColor(p.tripIndex) : C.empty, w: lw - 2 });
      const v = p.final ?? 0;
      const w = (Math.abs(v) / maxAbs) * (v >= 0 ? span * 0.68 : span * 0.32);
      fill(v >= 0 ? (p.kind === "trip" ? tripColor(p.tripIndex) : C.good) : C.bad);
      pdf.roundedRect(v >= 0 ? mid : mid - w, at.y, Math.max(0.8, w), 5, 1, 1, "F");
      T(p.final != null ? rs(p.final) : "-", W - M, at.y + 3.8, { size: 7.5, bold: true, color: v >= 0 ? C.good : C.bad, align: "right" });
      at.y += 7;
    });
    stroke(C.faint, 0.3); pdf.line(mid, at.y - parts.length * 7 - 1, mid, at.y);
    at.y += 3;
    note(`Counted on ${dmy(m.day)} in ${m.mode} mode, the day the Outstation trip was completed: the same figures as its Journey row on Profitability. Each trip carries the running cost of its own km; the empty runs (on the sheet beyond the trips' km, and between sheets) are their own lines.`);
    if (m.excluded_from_totals) note("A trip of this journey is under audit review, so Profitability leaves it out of the totals.", C.warn);
  }

  // ================================================== 5 documents
  if (docs) {
    const before = pdf.getNumberOfPages();
    const done: { code: string; ti: number; list: { label: string; status: string; ok: boolean }[] }[] = [];
    for (let i = 0; i < j.trips.length; i++) {
      const d = docs[i];
      if (!d) { done.push({ code: j.trips[i].trip.trip_id, ti: i, list: [{ label: "Documents", status: "Couldn't be loaded", ok: false }] }); continue; }
      const list = await addDocuments(pdf, { M, BOTTOM, chrome: k.chrome, T }, j.trips[i], d, `${j.trips[i].trip.trip_id}  |  `);
      done.push({ code: j.trips[i].trip.trip_id, ti: i, list });
    }
    section("Documents", "Each trip's documents follow, each on a page of its own, exactly as they print.");
    for (const g of done) {
      room(30);
      chip(M, at.y + 3, g.code, [C.white, tripColor(g.ti)], 7.5);
      at.y += 7;
      const dw = (FULL - 9) / 4;
      g.list.forEach((d, i) => {
        const x = M + (i % 4) * (dw + 3), dy = at.y + Math.floor(i / 4) * 17;
        box(x, dy, dw, 14.5, d.ok ? C.goodTint : C.soft, d.ok ? undefined : C.line);
        T(d.label, x + 3, dy + 5.8, { size: 7.8, bold: true, color: d.ok ? C.good : C.muted, w: dw - 6 });
        T(d.ok ? "Attached" : d.status, x + 3, dy + 10.8, { size: 6.4, color: d.ok ? C.good : C.muted, w: dw - 6 });
      });
      at.y += Math.ceil(g.list.length / 4) * 17 + 3;
    }
    const listPage = pdf.getNumberOfPages();
    // The list page(s) go in front of the documents.
    const listPages = listPage - (before + done.reduce((s, g) => s + g.list.filter((d) => d.ok).length, 0));
    for (let p = 0; p < listPages; p++) pdf.movePage(listPage - listPages + 1 + p, before + 1 + p);
  }

  k.footer(`Canaan Global International   |   Journey Overview Report   |   ${code}   |   made ${when(new Date().toISOString())}`);
  const name = `Journey_Overview_${code}.pdf`;
  if (deliver) deliver(pdf, name); else { trackExport(name); pdf.save(name); }
  void gap; void dashed;
}
