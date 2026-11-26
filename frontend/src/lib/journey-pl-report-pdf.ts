/**
 * Journey Profitability Report — the page's journeys for a period as a designed
 * PDF (A4 landscape, the Overview Reports' look: lib/overview-pdf-kit.ts):
 *   summary (the result, where the hire and the km went, how it ties to
 *   Profitability, points to check) → what the journeys say (with Return Trips
 *   against without, best and worst, by truck) → every journey by month →
 *   each journey part by part (optional).
 * Data: GET /pl-summary/journeys (journey_pl.py) — the page's own numbers.
 * No cost-per-km figures (the client's rule for reports).
 */
import type { jsPDF } from "jspdf";
import type { JourneyProfitability, JourneyRow } from "./api";
import { dmy } from "./report-pdf-kit";
import { C, TONE, COST_COLORS, TRIP_COLORS, overviewKit, rs, n0, when, type RGB, type Tone } from "./overview-pdf-kit";
import { trackExport } from "@/hooks/useActivityTracking";

export type JourneyPlReport = {
  data: JourneyProfitability;
  startDate: string; endDate: string; mode: string;
  search?: string; onlyJourneys?: boolean;
  /** Each journey part by part (a card each). */
  parts: boolean;
  filename?: string;
  deliver?: (pdf: jsPDF, name: string) => void;
};

// ============================================================== the parts of a journey, in run order
type JPart = { kind: "trip" | "empty" | "gap" | "home"; label: string; from: string; to: string; km: number; final: number | null; ti: number };

/** Journey Profitability's parts: the run from the truck's last trip, each trip
 *  with the empty run to its pickup before it, then the run back. */
export function partsOf(j: JourneyRow): JPart[] {
  const out: JPart[] = [];
  const er = j.emptyRun && j.emptyRun.km > 0 ? j.emptyRun : null;
  const legs = er ? (er.legs?.length ? er.legs : [{ from: j.legs[j.legs.length - 1]?.to ?? "", to: "", km: er.km, before: null }]) : [];
  const lk = legs.reduce((s, l) => s + l.km, 0) || 1;
  const emptyOf = (l: (typeof legs)[number]): JPart => ({
    kind: l.before ? "empty" : "home", label: l.before ? "Empty run" : "Run back",
    from: l.from, to: l.to || (l.before ? j.legs.find((x) => x.tripCode === l.before)?.from : j.closing?.to) || "",
    km: ((er?.km ?? 0) * l.km) / lk, final: er?.finalProfit == null ? null : (er.finalProfit * l.km) / lk, ti: -1,
  });
  const gapOf = (g: JourneyRow["gaps"][number]): JPart => ({
    kind: "gap", label: g.inside ? "Between sheets" : `From ${g.fromTrip}`, from: g.from, to: g.to, km: g.km, final: g.finalProfit, ti: -1,
  });
  j.gaps.filter((g) => !g.inside).forEach((g) => out.push(gapOf(g)));
  j.legs.forEach((l, i) => {
    j.gaps.filter((g) => g.inside && g.toTrip === l.tripCode).forEach((g) => out.push(gapOf(g)));
    legs.forEach((e) => { if (e.before === l.tripCode) out.push(emptyOf(e)); });
    out.push({ kind: "trip", label: l.tripCode, from: l.from, to: l.to, km: l.km ?? 0, final: l.finalProfit, ti: i });
  });
  legs.forEach((e) => { if (!e.before || !j.legs.some((l) => l.tripCode === e.before)) out.push(emptyOf(e)); });
  return out;
}

const tripColor = (i: number): RGB => TRIP_COLORS[Math.max(0, i) % TRIP_COLORS.length];
const mix = (c: RGB, w: number): RGB => c.map((v) => Math.round(v + (255 - v) * w)) as RGB;
const sum = <T,>(xs: T[], g: (x: T) => number | null | undefined) => xs.reduce((s, x) => s + (g(x) ?? 0), 0);
const toneOf = (v: number | null | undefined): Tone => (v == null ? "grey" : v > 0 ? "good" : v < 0 ? "bad" : "grey");
const colorOf = (v: number | null | undefined): RGB => TONE[toneOf(v)][0];
const longDate = (iso: string) => {
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime()) ? dmy(iso) : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
};
const monthName = (ym: string) => {
  const d = new Date(`${ym}-01T00:00:00`);
  return Number.isNaN(d.getTime()) ? "No date" : d.toLocaleDateString("en-GB", { month: "long", year: "numeric" });
};
const kindOf = (j: JourneyRow) => (j.isJourney ? `Outstation + ${j.trips - 1} Return` : j.category === "OUTSTATION" ? "Outstation alone"
  : j.category.replace("LOCAL CFS", "Local CFS").replace(/\b([A-Z])([A-Z]+)\b/g, (_, a: string, b: string) => a + b.toLowerCase()));
const routeOf = (j: JourneyRow) => {
  const stops = [j.legs[0]?.from ?? "", ...j.legs.map((l) => l.to)].filter(Boolean);
  return stops.filter((s, i) => i === 0 || s.toUpperCase() !== stops[i - 1].toUpperCase()).join(" -> ");
};
const emptyKmOf = (j: JourneyRow) => (j.emptyRun?.km ?? 0) + (j.gapKm ?? 0);
const allKmOf = (j: JourneyRow) => sum(j.legs, (l) => l.km) + emptyKmOf(j);

// ============================================================== the PDF
export async function downloadJourneyPlReportPdf(o: JourneyPlReport) {
  const { default: JsPDF } = await import("jspdf");
  const pdf: jsPDF = new JsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
  const period = `${longDate(o.startDate)} to ${longDate(o.endDate)}`;
  const k = overviewKit(pdf, `Journey Profitability  |  ${period}  |  ${o.mode} mode`, true);
  const { W, M, FULL, BOTTOM, at, T, fill, stroke, box, chip, dot, room, section, note, emptyState, width } = k;

  const all = o.data.journeys;
  const tot = o.data.totals;
  const J = all.filter((j) => !j.excludedFromTotals);              // what the totals count
  const judged = J.filter((j) => j.finalProfit != null);
  const hire = sum(J, (j) => j.hire);
  const jHire = sum(judged, (j) => j.hire);
  const tripExp = sum(judged, (j) => j.tripExpenses);
  const diesel = sum(judged, (j) => sum(j.legs, (l) => l.diesel));
  const truck = sum(judged, (j) => sum(j.legs, (l) => l.truckExpenses));
  const emptyCost = -sum(judged, (j) => (j.emptyRun?.finalProfit ?? 0) + sum(j.gaps, (g) => g.finalProfit));
  const final = judged.length ? sum(judged, (j) => j.finalProfit) : null;
  const margin = final != null && jHire > 0 ? (final * 100) / jHire : null;
  const loadedKm = sum(J, (j) => sum(j.legs, (l) => l.km));
  const sheetEmpty = sum(J, (j) => j.emptyRun?.km);
  const betweenKm = sum(J, (j) => j.gapKm);
  const allKm = loadedKm + sheetEmpty + betweenKm;
  const emptyPct = allKm > 0 ? ((sheetEmpty + betweenKm) * 100) / allKm : null;
  const trucks = new Set(all.map((j) => j.truckId)).size;
  const losers = judged.filter((j) => (j.finalProfit ?? 0) < 0);

  // ================================================== 1 summary
  k.chrome();
  const HERO = 60;
  fill(C.brand); pdf.rect(0, 2.2, W, HERO, "F");
  fill(C.brand2); pdf.rect(0, HERO - 8, W, 10.2, "F");
  T("JOURNEY PROFITABILITY REPORT", M, 14, { size: 7.5, bold: true, color: C.brandSoft });
  T(period, M, 27, { size: 24, bold: true, color: C.white });
  T([`${o.mode} mode`, o.onlyJourneys ? "Journeys with Return Trips only" : "Every trip (a trip on its own is a journey of one)",
    o.search ? `Search "${o.search}"` : ""].filter(Boolean).join("   |   "), M, 35, { size: 9, bold: true, color: C.white, w: 170 });
  let cx = M;
  for (const c of [`${all.length} journeys`, `${tot.withReturnTrips} with Return Trips`, `${tot.trips} trips`, `${trucks} trucks`])
    cx += chip(cx, 44, c, [C.white, C.brand2], 7) + 2.5;
  T("Each journey counts in the period its first trip (the Outstation trip) was completed in. Same figures as the Journey Profitability page.",
    M, HERO - 1.8, { size: 6.6, color: C.brandSoft, w: 200 });
  // the result, top right
  {
    const bw = 76, bx = W - M - bw, by = 11, bh = 38;
    box(bx, by, bw, bh, C.brand2);
    const good: RGB = [134, 239, 172], bad: RGB = [253, 164, 175];
    const rc = final == null ? C.brandSoft : final >= 0 ? good : bad;
    T(final == null ? "NOT JUDGED YET" : final >= 0 ? "FINAL PROFIT" : "FINAL LOSS", bx + 6, by + 8, { size: 7, bold: true, color: C.brandSoft });
    T(final != null ? rs(final) : "-", bx + 6, by + 21, { size: 19, bold: true, color: rc, w: bw - 10 });
    T(margin != null ? `${margin.toFixed(1)}% of the hire kept` : "", bx + 6, by + 28, { size: 7.5, bold: true, color: C.white });
    T(`${judged.length} of ${J.length} journeys judged`, bx + 6, by + 33.5, { size: 6.5, color: C.brandSoft });
  }
  at.y = HERO + 8;
  k.tiles([
    { label: "Hire", value: rs(hire), tone: "brand", hint: `${tot.trips} trips` },
    { label: "Profitable", value: String(judged.length - losers.length), tone: "good", hint: "journeys" },
    { label: "Loss-making", value: String(losers.length), tone: losers.length ? "bad" : "grey", hint: losers.length ? `lost ${rs(-sum(losers, (j) => j.finalProfit))}` : "journeys" },
    { label: "Km run", value: `${n0(allKm)} km`, hint: "loaded and empty" },
    { label: "Empty km", value: emptyPct != null ? `${emptyPct.toFixed(1)}%` : "-", tone: emptyPct != null && emptyPct > 20 ? "warn" : undefined, hint: `${n0(sheetEmpty + betweenKm)} km with no load` },
  ], 18);

  // two columns: the money and the km (left), points to check (right)
  const LW = 168, RX = M + LW + 8, RW = FULL - LW - 8;
  const top = at.y;
  const label = (s: string, x: number, y: number, right?: string, rx?: number) => {
    T(s, x, y, { size: 7.5, bold: true, color: C.brand });
    if (right) T(right, rx ?? x + LW, y, { size: 7, color: C.muted, align: "right" });
  };
  const stacked = (y: number, x: number, w: number, base: number, segs: { v: number; c: RGB; hatch?: boolean; text?: string }[]) => {
    const h = 8;
    fill(C.greyTint); pdf.roundedRect(x, y, w, h, 2, 2, "F");
    let sx = x;
    for (const s of segs) {
      if (s.v <= 0) continue;
      const sw = (w * s.v) / base;
      fill(s.c); pdf.rect(sx, y, sw, h, "F");
      if (s.hatch) { stroke(C.white, 0.15); for (let hx = sx + 1.5; hx < sx + sw; hx += 2) pdf.line(hx, y + h, Math.min(hx + 2, sx + sw), y); }
      const t = s.text ?? "";
      if (t && width(t, 5.8, true) + 3 < sw) T(t, sx + sw / 2, y + 5.3, { size: 5.8, bold: true, color: C.white, align: "center" });
      stroke(C.white, 0.4); pdf.line(sx + sw, y, sx + sw, y + h);
      sx += sw;
    }
    return h;
  };
  const legend = (y: number, x: number, items: { label: string; c: RGB }[]) => {
    let lx = x;
    for (const g of items) {
      fill(g.c); pdf.roundedRect(lx, y - 2.3, 2.6, 2.6, 0.6, 0.6, "F");
      T(g.label, lx + 3.8, y, { size: 6.8, color: C.body });
      lx += width(g.label, 6.8) + 9;
    }
  };
  let ly = top;
  if (jHire > 0 && final != null) {
    const costs = tripExp + diesel + truck + emptyCost;
    label("WHERE THE HIRE WENT", M, ly + 2, `Hire ${rs(jHire)}  |  costs ${rs(costs)}  (judged journeys)`);
    ly += 5;
    const lines = [
      { label: "Trip expenses", v: tripExp, c: COST_COLORS[0] }, { label: "Diesel", v: diesel, c: COST_COLORS[1] },
      { label: "Truck running", v: truck, c: COST_COLORS[4] }, { label: "Empty runs", v: emptyCost, c: C.empty, hatch: true },
      ...(final > 0 ? [{ label: "Profit", v: final, c: C.good }] : []),
    ];
    const base = Math.max(jHire, costs);
    ly += stacked(ly, M, LW, base, lines.map((l) => ({ ...l, text: rs(l.v) })));
    if (costs > jHire) {
      const hx = M + (LW * jHire) / base;
      stroke(C.bad, 0.6); pdf.line(hx, ly - 9.5, hx, ly + 1.5);
      T("HIRE ENDS", hx - 1.2, ly - 2.7, { size: 5.5, bold: true, color: C.white, align: "right" });
    }
    ly += 4.5;
    legend(ly, M, lines.map((l) => ({ label: `${l.label} ${(l.v * 100) / jHire < 1 ? "<1" : Math.round((l.v * 100) / jHire)}%`, c: l.c })));
    ly += 8;
  }
  if (allKm > 0) {
    label("WHERE THE KM WENT", M, ly + 2, `${n0(allKm)} km in all`);
    ly += 5;
    ly += stacked(ly, M, LW, allKm, [
      { v: loadedKm, c: C.brand, text: `${n0(loadedKm)} km loaded` },
      { v: sheetEmpty, c: C.empty, hatch: true, text: `${n0(sheetEmpty)}` },
      { v: betweenKm, c: [180, 83, 9], hatch: true, text: `${n0(betweenKm)}` },
    ]);
    ly += 4.5;
    legend(ly, M, [{ label: `Loaded (the trips' own km) ${n0(loadedKm)}`, c: C.brand },
      { label: `Empty on the trip sheets ${n0(sheetEmpty)}`, c: C.empty }, { label: `Between sheets ${n0(betweenKm)}`, c: [180, 83, 9] }]);
    ly += 8;
  }
  // how it ties to Profitability
  const rc = tot.reconcile;
  if (rc) {
    label("HOW IT TIES TO PROFITABILITY", M, ly + 2);
    ly += 5;
    const rows: [string, number, boolean?][] = [
      ["Profitability: the trips' Final Profit (Empty run rows included)", rc.profitability],
      ...(Math.abs(rc.betweenSheets) >= 1 ? [["Km between sheets, counted with another period there", rc.betweenSheets] as [string, number]] : []),
      ...(Math.abs(rc.returnsElsewhere) >= 1 ? [["Return Trips of this period counted with an earlier journey", rc.returnsElsewhere] as [string, number]] : []),
      ...(Math.abs(rc.returnsFromOutside) >= 1 ? [["Return Trips of another period counted with this period's journeys", rc.returnsFromOutside] as [string, number]] : []),
      ...(Math.abs(rc.other) >= 1 ? [["Other (rounding, trips under review)", rc.other] as [string, number]] : []),
      ["Journey Profitability: the journeys' Final Profit", rc.journeys, true],
    ];
    rows.forEach(([l, v, b], i) => {
      if (i % 2 === 0 && !b) { fill(C.soft); pdf.rect(M, ly - 1, LW, 5.6, "F"); }
      if (b) { stroke(C.brand, 0.4); pdf.line(M, ly - 1, M + LW, ly - 1); }
      T(l, M + 2, ly + 2.8, { size: 7, bold: !!b, color: b ? C.ink : C.body, w: LW - 40 });
      T(rs(v), M + LW - 2, ly + 2.8, { size: 7.3, bold: true, color: b ? colorOf(v) : C.ink, align: "right" });
      ly += 5.6;
    });
  }

  // points to check (right column)
  type Pt = { tone: Tone; title: string; text: string };
  const pts: Pt[] = [];
  if (losers.length) pts.push({ tone: "bad", title: `${losers.length} loss-making journey${losers.length > 1 ? "s" : ""}`,
    text: `Worst: ${losers.sort((a, b) => (a.finalProfit ?? 0) - (b.finalProfit ?? 0)).slice(0, 3).map((j) => `${j.tripCode} (${rs(j.finalProfit)})`).join(", ")}.` });
  const notJudged = J.length - judged.length;
  if (notJudged) pts.push({ tone: "warn", title: `${notJudged} not judged yet`, text: "No diesel rate for the truck, or a trip sheet with no km. Their hire is counted, their profit isn't." });
  const heavy = J.filter((j) => { const a = allKmOf(j); return a > 0 && emptyKmOf(j) / a > 0.25; });
  if (heavy.length) pts.push({ tone: "warn", title: `${heavy.length} with a lot of empty running`, text: `Over a quarter of their km ran with no load: ${heavy.slice(0, 4).map((j) => j.tripCode).join(", ")}${heavy.length > 4 ? "..." : ""}.` });
  const off = J.filter((j) => j.plannedKm && j.km && Math.abs(j.km - j.plannedKm) / j.plannedKm > 0.15);
  if (off.length) pts.push({ tone: "warn", title: `${off.length} off the planned km`, text: `The sheet km is more than 15% away from the plan: ${off.slice(0, 4).map((j) => j.tripCode).join(", ")}${off.length > 4 ? "..." : ""}.` });
  if (tot.flagged) pts.push({ tone: "warn", title: `${tot.flagged} under review`, text: "A trip is flagged in the audit: left out of the totals until it's cleared." });
  if (tot.waitingReturnTrips.length) pts.push({ tone: "info", title: `${tot.waitingReturnTrips.length} Return Trip${tot.waitingReturnTrips.length > 1 ? "s" : ""} waiting`, text: `For their Outstation trip's sheet: ${tot.waitingReturnTrips.slice(0, 4).join(", ")}.` });
  if (betweenKm > 0) pts.push({ tone: "info", title: `${n0(betweenKm)} km between sheets`, text: "Run between one sheet's End KM and the next one's Start KM, on no sheet: charged to the journey after them." });
  const msgs = J.flatMap((j) => j.flags);
  const common = [...new Set(msgs)].map((m) => [m, msgs.filter((x) => x === m).length] as const).sort((a, b) => b[1] - a[1])[0];
  if (common && common[1] > 1) pts.push({ tone: "grey", title: "Most common note", text: `${common[0]} (${common[1]} journeys).` });
  {
    let py = top;
    T("POINTS TO CHECK", RX, py + 2, { size: 7.5, bold: true, color: C.brand });
    py += 5.5;
    if (!pts.length) {
      box(RX, py, RW, 12, C.goodTint);
      T("Nothing unusual in this period.", RX + 4, py + 7.4, { size: 8, bold: true, color: C.good });
    }
    for (const p of pts) {
      const tl = k.lines(p.text, RW - 8, 6.6);
      const h = 7 + tl.length * 3;
      if (py + h > BOTTOM) break;
      const [fg, bg] = TONE[p.tone];
      box(RX, py, RW, h, bg);
      fill(fg); pdf.roundedRect(RX, py, 1.6, h, 0.8, 0.8, "F");
      T(p.title, RX + 4.5, py + 4.4, { size: 7.4, bold: true, color: fg, w: RW - 7 });
      tl.forEach((l, i) => T(l, RX + 4.5, py + 8.2 + i * 3, { size: 6.6, color: C.body }));
      py += h + 2.2;
    }
  }

  // ================================================== 2 what the journeys say
  section("What the journeys say", "Journeys with Return Trips against trips run on their own, the best and the worst, and each truck.");
  {
    const groups = [
      { name: "Outstation + Return Trips", c: C.brand, js: J.filter((j) => j.isJourney) },
      { name: "Outstation, no Return Trip", c: [13, 148, 136] as RGB, js: J.filter((j) => !j.isJourney && j.category === "OUTSTATION") },
      ...(o.onlyJourneys ? [] : [{ name: "Other trips (Local, CFS, Shifting)", c: [124, 58, 237] as RGB, js: J.filter((j) => !j.isJourney && j.category !== "OUTSTATION") }]),
    ];
    const gw = (FULL - 4 * (groups.length - 1)) / groups.length, gh = 50;
    room(gh + 6);
    groups.forEach((g, i) => {
      const x = M + i * (gw + 4), y = at.y;
      const jd = g.js.filter((j) => j.finalProfit != null);
      const fp = jd.length ? sum(jd, (j) => j.finalProfit) : null;
      const hj = sum(jd, (j) => j.hire);
      const mg = fp != null && hj > 0 ? (fp * 100) / hj : null;
      const km = sum(g.js, allKmOf), ek = sum(g.js, emptyKmOf);
      box(x, y, gw, gh, C.white, C.line);
      fill(g.c); pdf.roundedRect(x, y, gw, 9, 2.2, 2.2, "F"); pdf.rect(x, y + 5, gw, 4, "F");
      T(g.name, x + 4, y + 6, { size: 8, bold: true, color: C.white, w: gw - 30 });
      T(`${g.js.length} journey${g.js.length === 1 ? "" : "s"}`, x + gw - 4, y + 6, { size: 7, bold: true, color: C.white, align: "right" });
      T("PROFIT PER JOURNEY (AVERAGE)", x + 4, y + 15, { size: 5.8, bold: true, color: C.muted });
      T(jd.length ? rs((fp ?? 0) / jd.length) : "-", x + 4, y + 23, { size: 15, bold: true, color: colorOf(fp) });
      const rows: [string, string, RGB?][] = [
        ["Hire", rs(sum(g.js, (j) => j.hire))],
        ["Final profit", fp != null ? rs(fp) : "-", colorOf(fp)],
        ["Margin", mg != null ? `${mg.toFixed(1)}%` : "-", colorOf(mg)],
        ["Empty km", km > 0 ? `${((ek * 100) / km).toFixed(1)}% (${n0(ek)} of ${n0(km)})` : "-"],
      ];
      rows.forEach(([l, v, c], ri) => {
        const ry = y + 29 + ri * 5;
        T(l, x + 4, ry, { size: 7, color: C.muted });
        T(v, x + gw - 4, ry, { size: 7.4, bold: true, color: c ?? C.ink, align: "right" });
      });
      // margin meter
      if (mg != null) {
        const mw = gw - 8, my = y + gh - 3.5;
        fill(C.greyTint); pdf.roundedRect(x + 4, my, mw, 1.6, 0.8, 0.8, "F");
        fill(colorOf(mg)); pdf.roundedRect(x + 4, my, Math.max(1, (mw * Math.min(Math.abs(mg), 100)) / 100), 1.6, 0.8, 0.8, "F");
      }
    });
    at.y += gh + 8;

    // best and worst, side by side
    const ranked = [...judged].sort((a, b) => (b.finalProfit ?? 0) - (a.finalProfit ?? 0));
    const best = ranked.slice(0, 10), worst = [...ranked].reverse().slice(0, 10).filter((j) => !best.includes(j) || ranked.length <= 10);
    const colW = (FULL - 8) / 2;
    const rows = Math.max(best.length, worst.length);
    room(10 + rows * 6.4);
    const maxAbs = Math.max(1, ...ranked.map((j) => Math.abs(j.finalProfit ?? 0)));
    const list = (x: number, title: string, js: JourneyRow[], tone: Tone) => {
      let y = at.y;
      T(title, x, y + 2, { size: 7.5, bold: true, color: TONE[tone][0] });
      stroke(C.line); pdf.line(x + width(title, 7.5, true) + 3, y + 1, x + colW, y + 1);
      y += 6;
      js.forEach((j, i) => {
        T(String(i + 1), x + 2, y + 3.5, { size: 6.5, bold: true, color: C.faint, align: "center" });
        T(j.tripCode, x + 6, y + 3.5, { size: 7.2, bold: true, color: C.ink });
        T(`${j.registrationNumber || j.truckId}  |  ${routeOf(j)}`, x + 26, y + 3.5, { size: 6.4, color: C.muted, w: 62 });
        const bx = x + 92, bwMax = colW - 92 - 26, v = j.finalProfit ?? 0;
        fill(C.greyTint); pdf.roundedRect(bx, y + 1, bwMax, 3.4, 1, 1, "F");
        fill(TONE[toneOf(v)][0]); pdf.roundedRect(bx, y + 1, Math.max(1, (bwMax * Math.abs(v)) / maxAbs), 3.4, 1, 1, "F");
        T(rs(v), x + colW, y + 3.6, { size: 7.2, bold: true, color: colorOf(v), align: "right" });
        y += 6.4;
      });
      return y;
    };
    if (!ranked.length) emptyState("No journey can be judged in this period yet.");
    else {
      const y1 = list(M, "BEST JOURNEYS", best, "good");
      const y2 = list(M + colW + 8, "WORST JOURNEYS", worst, "bad");
      at.y = Math.max(y1, y2) + 4;
    }

    // by truck
    type TRow = { truck: string; reg: string; n: number; km: number; ek: number; hire: number; fp: number | null; jh: number };
    const byTruck = new Map<string, TRow>();
    for (const j of J) {
      const r = byTruck.get(j.truckId) ?? { truck: j.truckId, reg: j.registrationNumber, n: 0, km: 0, ek: 0, hire: 0, fp: null, jh: 0 };
      r.n += 1; r.km += allKmOf(j); r.ek += emptyKmOf(j); r.hire += j.hire;
      if (j.finalProfit != null) { r.fp = (r.fp ?? 0) + j.finalProfit; r.jh += j.hire; }
      byTruck.set(j.truckId, r);
    }
    const tr = [...byTruck.values()].sort((a, b) => (b.fp ?? -Infinity) - (a.fp ?? -Infinity));
    k.sub("By truck", C.brand, `${tr.length} trucks`);
    const maxT = Math.max(1, ...tr.map((r) => Math.abs(r.fp ?? 0)));
    const cols = [{ h: "Truck", w: 52 }, { h: "Journeys", w: 18, a: "right" }, { h: "Km", w: 22, a: "right" }, { h: "Empty km", w: 30, a: "right" },
      { h: "Hire", w: 30, a: "right" }, { h: "Final profit", w: 30, a: "right" }, { h: "Margin", w: 18, a: "right" }, { h: "", w: 69 }] as const;
    const xs: number[] = []; { let x = M; for (const c of cols) { xs.push(x); x += c.w; } }
    const head = () => {
      fill(C.brandTint); pdf.roundedRect(M, at.y, FULL, 6.5, 1.5, 1.5, "F");
      cols.forEach((c, i) => { const a = "a" in c ? c.a : "left"; T(c.h.toUpperCase(), a === "right" ? xs[i] + c.w - 2 : xs[i] + 2, at.y + 4.3, { size: 6.2, bold: true, color: C.brand, align: a }); });
      at.y += 7.5;
    };
    room(20); head();
    tr.forEach((r, ri) => {
      if (at.y + 6 > BOTTOM) { k.addPage(); head(); }
      if (ri % 2) { fill(C.soft); pdf.rect(M, at.y - 1, FULL, 6, "F"); }
      const mg = r.fp != null && r.jh > 0 ? (r.fp * 100) / r.jh : null;
      const ep = r.km > 0 ? (r.ek * 100) / r.km : null;
      const cells: [string, RGB?, boolean?][] = [
        [`${r.reg || r.truck}${r.reg && r.reg !== r.truck ? `  (${r.truck})` : ""}`, C.ink, true], [String(r.n)], [n0(r.km)],
        [ep != null ? `${n0(r.ek)}  (${ep.toFixed(0)}%)` : "-", ep != null && ep > 25 ? C.warn : undefined],
        [rs(r.hire)], [r.fp != null ? rs(r.fp) : "-", colorOf(r.fp), true], [mg != null ? `${mg.toFixed(1)}%` : "-", colorOf(mg)],
      ];
      cells.forEach(([v, c, b], i) => {
        const a = "a" in cols[i] ? (cols[i] as { a: "right" }).a : "left";
        T(v, a === "right" ? xs[i] + cols[i].w - 2 : xs[i] + 2, at.y + 3, { size: 7.2, bold: b, color: c ?? C.body, align: a, w: cols[i].w - 3 });
      });
      // a bar each side of zero
      const bx = xs[7] + 4, bw = cols[7].w - 6, mid = bx + bw * 0.3;
      if (r.fp != null) {
        const w = (Math.abs(r.fp) / maxT) * (r.fp >= 0 ? bw * 0.7 : bw * 0.3);
        fill(r.fp >= 0 ? C.good : C.bad); pdf.roundedRect(r.fp >= 0 ? mid : mid - w, at.y + 0.6, Math.max(0.8, w), 3.2, 0.8, 0.8, "F");
      }
      stroke(C.faint, 0.2); pdf.line(mid, at.y - 1, mid, at.y + 5);
      at.y += 6;
    });
    at.y += 3;
  }

  // ================================================== 3 every journey
  section("Every journey", "By month, newest last. Km: loaded and empty (on the sheet and between sheets). Costs: everything taken off the hire, empty runs included.");
  {
    const cols: { h: string; w: number; a?: "right" | "center" }[] = [
      { h: "Journey", w: 24 }, { h: "Completed", w: 18 }, { h: "Type", w: 27 }, { h: "Truck", w: 21 }, { h: "Route", w: 60 },
      { h: "Km", w: 13, a: "right" }, { h: "Loaded | empty", w: 24, a: "center" }, { h: "Hire", w: 21, a: "right" },
      { h: "Costs", w: 21, a: "right" }, { h: "Final profit", w: 24, a: "right" }, { h: "Margin", w: 15, a: "right" },
    ];
    const scale = FULL / cols.reduce((s, c) => s + c.w, 0);
    cols.forEach((c) => { c.w *= scale; });
    const xs: number[] = []; { let x = M; for (const c of cols) { xs.push(x); x += c.w; } }
    const ax = (i: number) => (cols[i].a === "right" ? xs[i] + cols[i].w - 2 : cols[i].a === "center" ? xs[i] + cols[i].w / 2 : xs[i] + 2);
    const head = () => {
      fill(C.brandTint); pdf.roundedRect(M, at.y, FULL, 6.5, 1.5, 1.5, "F");
      cols.forEach((c, i) => T(c.h.toUpperCase(), ax(i), at.y + 4.3, { size: 6.1, bold: true, color: C.brand, align: c.a ?? "left" }));
      at.y += 7.5;
    };
    const months = new Map<string, JourneyRow[]>();
    for (const j of [...all].sort((a, b) => (a.tripDate || "").localeCompare(b.tripDate || "") || a.tripCode.localeCompare(b.tripCode)))
      months.set((j.tripDate || "").slice(0, 7) || "none", [...(months.get((j.tripDate || "").slice(0, 7) || "none") ?? []), j]);
    head();
    for (const [ym, js] of months) {
      if (at.y + 16 > BOTTOM) { k.addPage(); head(); }
      const mj = js.filter((j) => !j.excludedFromTotals && j.finalProfit != null);
      const mf = mj.length ? sum(mj, (j) => j.finalProfit) : null;
      box(M, at.y - 0.5, FULL, 7, C.brand, undefined, 1.5);
      T(monthName(ym), M + 3, at.y + 4.2, { size: 8, bold: true, color: C.white });
      T(`${js.length} journeys   |   hire ${rs(sum(js.filter((j) => !j.excludedFromTotals), (j) => j.hire))}   |   final profit ${mf != null ? rs(mf) : "-"}`,
        W - M - 3, at.y + 4.2, { size: 7, bold: true, color: C.white, align: "right" });
      at.y += 8.5;
      js.forEach((j, ri) => {
        if (at.y + 6.4 > BOTTOM) { k.addPage(); head(); }
        if (j.excludedFromTotals) { fill(C.warnTint); pdf.rect(M, at.y - 1, FULL, 6.4, "F"); }
        else if (ri % 2) { fill(C.soft); pdf.rect(M, at.y - 1, FULL, 6.4, "F"); }
        const costs = j.finalProfit != null ? j.hire - j.finalProfit : null;
        const mg = j.finalProfit != null && j.hire > 0 ? (j.finalProfit * 100) / j.hire : null;
        const typeC: RGB = j.isJourney ? C.brand : j.category === "OUTSTATION" ? [13, 148, 136] : [124, 58, 237];
        const v: [string, RGB?, boolean?][] = [
          [j.tripCode, typeC, true], [dmy(j.tripDate)], [kindOf(j), typeC], [j.registrationNumber || j.truckId], [routeOf(j)],
          [n0(allKmOf(j))], [""], [rs(j.hire)], [costs != null ? rs(costs) : "-"],
          [j.finalProfit != null ? rs(j.finalProfit) : j.excludedFromTotals ? "under review" : "not judged", j.finalProfit != null ? colorOf(j.finalProfit) : C.muted, j.finalProfit != null],
          [mg != null ? `${mg.toFixed(1)}%` : "-", colorOf(mg)],
        ];
        v.forEach(([t, c, b], i) => { if (t) T(t, ax(i), at.y + 3.2, { size: 7, bold: b, color: c ?? C.body, align: cols[i].a ?? "left", w: cols[i].w - 3 }); });
        // loaded / empty km
        const a = allKmOf(j);
        if (a > 0) {
          const bx = xs[6] + 2, bw = cols[6].w - 4, lw = (bw * sum(j.legs, (l) => l.km)) / a;
          fill(C.brand); pdf.roundedRect(bx, at.y + 0.8, Math.max(0.5, lw), 3, 0.8, 0.8, "F");
          if (bw - lw > 0.3) { fill(C.empty); pdf.roundedRect(bx + lw, at.y + 0.8, bw - lw, 3, 0.8, 0.8, "F"); }
        }
        at.y += 6.4;
      });
      at.y += 2;
    }
    // the period's total
    room(9);
    stroke(C.brand, 0.5); pdf.line(M, at.y - 1, W - M, at.y - 1);
    T(`${all.length} journeys`, ax(0), at.y + 3.6, { size: 7.8, bold: true });
    T(n0(allKm), ax(5), at.y + 3.6, { size: 7.8, bold: true, align: "right" });
    T(rs(hire), ax(7), at.y + 3.6, { size: 7.8, bold: true, align: "right" });
    T(final != null ? rs(final) : "-", ax(9), at.y + 3.6, { size: 7.8, bold: true, color: colorOf(final), align: "right" });
    T(margin != null ? `${margin.toFixed(1)}%` : "-", ax(10), at.y + 3.6, { size: 7.8, bold: true, color: colorOf(margin), align: "right" });
    at.y += 9;
    note("Costs and profit only where a journey can be judged (its trucks have a diesel rate and its sheets have km). Rows in amber are under review and left out of the totals.");
  }

  // ================================================== 4 part by part
  if (o.parts && all.length) {
    section("Each journey, part by part", "In the order the truck ran it: each trip (its own km and profit) and each empty run (amber), with what it cost.");
    const cw = (FULL - 6) / 2, ch = 31;
    let col = 0;
    // A single trip with no empty run has nothing to break down (it's in "Every journey").
    const many = (j: JourneyRow) => partsOf(j).filter((p) => p.kind === "trip" || p.km > 0.5).length > 1;
    const sorted = [...all].filter(many).sort((a, b) => (a.tripDate || "").localeCompare(b.tripDate || "") || a.tripCode.localeCompare(b.tripCode));
    const plain = all.length - sorted.length;
    if (plain) note(`${plain} journey${plain > 1 ? "s are" : " is"} a single trip with no empty run: nothing to break down, so ${plain > 1 ? "they're" : "it's"} only in "Every journey".`);
    if (!sorted.length) emptyState("No journey in this period has more than one part.");
    for (const j of sorted) {
      if (col === 0) room(ch + 3);
      const x = M + col * (cw + 6), y = at.y;
      const ps = partsOf(j).filter((p) => p.kind === "trip" || p.km > 0.5);
      box(x, y, cw, ch, C.white, C.line);
      const typeC: RGB = j.isJourney ? C.brand : j.category === "OUTSTATION" ? [13, 148, 136] : [124, 58, 237];
      fill(typeC); pdf.roundedRect(x, y, 1.6, ch, 0.8, 0.8, "F");
      T(j.tripCode, x + 5, y + 6, { size: 9, bold: true, color: typeC });
      const tw = width(j.tripCode, 9, true);
      chip(x + 7 + tw, y + 5.7, kindOf(j), [typeC, mix(typeC, 0.86)], 5.8);
      const ps0 = partsOf(j).filter((p) => p.kind === "trip" || p.km > 0.5);
      const chain = [ps0[0]?.from || "?", ...ps0.map((p) => p.to || (p.kind === "home" ? "base / not explained" : "?"))]
        .filter((v, i, a) => i === 0 || v.toUpperCase() !== a[i - 1].toUpperCase()).join(" -> ");
      T(`${j.registrationNumber || j.truckId}  |  ${dmy(j.tripDate)}  |  ${chain}`, x + 5, y + 10.6, { size: 6.4, color: C.muted, w: cw - 52 });
      T(j.finalProfit != null ? rs(j.finalProfit) : j.excludedFromTotals ? "Under review" : "Not judged", x + cw - 4, y + 6.4,
        { size: 9.5, bold: true, color: j.finalProfit != null ? colorOf(j.finalProfit) : C.muted, align: "right" });
      T(`hire ${rs(j.hire)}  |  ${n0(allKmOf(j))} km`, x + cw - 4, y + 10.6, { size: 6.4, color: C.muted, align: "right" });
      // the strip
      const sy = y + 15, sx0 = x + 5, sw = cw - 10;
      const wt = (p: JPart) => Math.max(Math.pow(Math.max(p.km, 1), 0.6), p.kind === "trip" ? 10 : 6);
      const tw2 = ps.reduce((s, p) => s + wt(p), 0) || 1;
      let sx = sx0;
      ps.forEach((p, i) => {
        const w = (sw * wt(p)) / tw2;
        const c = p.kind === "trip" ? tripColor(p.ti) : C.empty;
        fill(p.kind === "trip" ? c : C.emptyTint);
        pdf.roundedRect(sx + 0.4, sy, w - 0.8, 6, 1.2, 1.2, "F");
        if (p.kind !== "trip") {
          stroke(C.empty, 0.5); pdf.setLineDashPattern([1, 0.8], 0); pdf.roundedRect(sx + 0.4, sy, w - 0.8, 6, 1.2, 1.2, "S"); pdf.setLineDashPattern([], 0);
        }
        const lab = p.kind === "trip" ? p.label : `${n0(p.km)} km empty`;
        const fits = width(lab, 5.8, true) + 2 < w - 1;
        T(fits ? lab : p.kind === "trip" ? p.label.replace(/^[A-Z]+-/, "") : `${n0(p.km)} km`, sx + w / 2, sy + 4, { size: 5.8, bold: true, color: p.kind === "trip" ? C.white : C.empty, align: "center", w: w - 1.5 });
        // under the part: km and profit (trips), cost (empty)
        const sub = p.kind === "trip" ? `${n0(p.km)} km` : p.label === "Run back" ? "back" : p.kind === "gap" ? "no sheet" : "to pickup";
        T(sub, sx + w / 2, sy + 9.6, { size: 5.4, color: C.muted, align: "center", w: w - 1 });
        T(p.final != null ? rs(p.final) : "-", sx + w / 2, sy + 13, { size: 5.8, bold: true, color: colorOf(p.final), align: "center", w: w - 1 });
        sx += w;
      });
      if (col === 1) at.y += ch + 3;
      col = 1 - col;
    }
    if (col === 1) at.y += ch + 3;
  }

  k.footer(`Canaan Global International   |   Journey Profitability Report   |   ${period}, ${o.mode} mode   |   made ${when(new Date().toISOString())}`);
  const name = o.filename ?? `Journey_Profitability_${o.startDate}_to_${o.endDate}.pdf`;
  if (o.deliver) o.deliver(pdf, name); else { trackExport(name); pdf.save(name); }
  void dot;
}
