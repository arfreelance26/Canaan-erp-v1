/**
 * Profitability → View → Download PDF: a report to read, not a printed
 * spreadsheet. Built in the browser (jsPDF) from the same figures the page
 * shows (backend pl_compute.py):
 *
 *   1. Summary   period · mode · Trip and Truck totals side by side ·
 *                why the two tabs differ · worth knowing (data health)
 *   2. Trucks    one row per truck, the key columns, its km split (loaded /
 *                empty / between sheets) and the diesel check, totals
 *   3. Trips     one row per trip, oldest first, the key columns and where
 *                its km came from, totals; a trip that can't be judged shows
 *                why. An Import trip is a Journey row (backend pl_journeys.py)
 *                with its trips and its own sheets' empty runs listed under
 *                it, as the page shows it opened. With the page's "Include
 *                empty runs" ticked, the other empty runs are rows too, placed
 *                as the page places them (lib/pl-empty-rows.ts).
 *
 * jsPDF's built-in fonts have no ₹, → or − — amounts are "Rs." and the text
 * is cleaned (clean()) so nothing prints as garbage.
 */
import type { PlComputed, PlJourney } from "@/lib/api";
import { emptyLegs, placeEmpties, readIncludeEmpty, type TripOrEmpty } from "@/lib/pl-empty-rows";
import { trackExport } from "@/hooks/useActivityTracking";

type Report = {
  /** View's choice: Trip Profitability, Truck Profitability, or both (the full report). */
  part?: "both" | "trips" | "trucks";
  computed: PlComputed;
  startDate: string;
  endDate: string;
  mode: string;
  search: string;
  filename: string;
  /** Where the finished PDF goes — the browser's download by default (a test can keep it). */
  deliver?: (pdf: import("jspdf").jsPDF, name: string) => void;
  /** Empty runs as rows of the Trips list — the page's "Include empty runs" tick by default. */
  includeEmpty?: boolean;
};

type Cell = { text: string; align?: "left" | "right" | "center"; color?: [number, number, number]; bold?: boolean };
type Column<R> = { header: string; width: number; align?: "left" | "right" | "center"; cell: (r: R) => Cell | string };

const NAVY: [number, number, number] = [27, 43, 94];
const GREEN: [number, number, number] = [0, 120, 60];
const RED: [number, number, number] = [192, 0, 0];
const GREY: [number, number, number] = [110, 110, 110];
const INK: [number, number, number] = [30, 30, 30];
const COMPANY = "Canaan Global International";

/** Characters the built-in fonts can't draw, swapped for ones they can. */
function clean(s: string): string {
  return s.replace(/₹\s?/g, "Rs. ").replace(/→/g, "->").replace(/−/g, "-").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
}
const money = (v: number | null | undefined) =>
  v == null ? "-" : `${v < 0 ? "-" : ""}${Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const km = (v: number) => (v > 0 ? v.toLocaleString("en-IN", { maximumFractionDigits: 0 }) : "-");
const d = (iso: string) => (iso ? iso.slice(0, 10).split("-").reverse().join("-") : "-");
const signed = (v: number | null | undefined): Cell =>
  v == null ? { text: "-", align: "right" } : { text: money(v), align: "right", color: v < 0 ? RED : GREEN, bold: true };

export async function downloadPlReportPdf({ computed, startDate, endDate, mode, search, filename, deliver, part = "both", includeEmpty }: Report): Promise<void> {
  const withEmpty = includeEmpty ?? readIncludeEmpty();
  const showTrips = part !== "trucks";
  const showTrucks = part !== "trips";
  const reportTitle = part === "trips" ? "Trip Profitability Report" : part === "trucks" ? "Truck Profitability Report" : "Profitability Report";
  const { default: jsPDF } = await import("jspdf");
  const pdf = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
  const W = pdf.internal.pageSize.getWidth();
  const H = pdf.internal.pageSize.getHeight();
  const M = 10;
  const period = `${d(startDate)} to ${d(endDate)}`;

  const text = (s: string, x: number, y: number, opts: { size?: number; bold?: boolean; color?: [number, number, number]; align?: "left" | "right" | "center"; maxWidth?: number } = {}) => {
    pdf.setFont("helvetica", opts.bold ? "bold" : "normal");
    pdf.setFontSize(opts.size ?? 8);
    pdf.setTextColor(...(opts.color ?? INK));
    pdf.text(clean(s), x, y, { align: opts.align ?? "left", maxWidth: opts.maxWidth });
  };
  /** Wrapped paragraph; returns the y after it. */
  const para = (s: string, x: number, y: number, width: number, size = 8, color: [number, number, number] = INK) => {
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(size);
    pdf.setTextColor(...color);
    const lines = pdf.splitTextToSize(clean(s), width) as string[];
    pdf.text(lines, x, y);
    return y + lines.length * size * 0.42 + 1.2;
  };
  const fit = (s: string, width: number) => {
    const t = clean(s);
    if (pdf.getTextWidth(t) <= width) return t;
    let cut = t;
    while (cut.length > 1 && pdf.getTextWidth(`${cut}…`) > width) cut = cut.slice(0, -1);
    return `${cut}…`;
  };
  const pageTitle = (title: string, sub?: string) => {
    text(COMPANY.toUpperCase(), M, 9, { size: 7, bold: true, color: GREY });
    text(`Profitability Report · ${period} · ${mode} mode`, W - M, 9, { size: 7, color: GREY, align: "right" });
    text(title, M, 17, { size: 14, bold: true, color: NAVY });
    if (sub) text(sub, M, 22, { size: 8, color: GREY });
    return sub ? 27 : 22;
  };

  /** A table that flows across pages, header repeated, totals row in bold. */
  function table<R>(rows: R[], cols: Column<R>[], total: Cell[] | null, startY: number, title: string, sub: string) {
    const scale = (W - M * 2) / cols.reduce((s, c) => s + c.width, 0);
    const widths = cols.map((c) => c.width * scale);
    const rowH = 5.6;
    let y = startY;
    const head = () => {
      pdf.setFillColor(...NAVY);
      pdf.rect(M, y, W - M * 2, rowH + 0.6, "F");
      let x = M;
      cols.forEach((c, i) => {
        const a = c.align ?? "left";
        const tx = a === "right" ? x + widths[i] - 1.5 : a === "center" ? x + widths[i] / 2 : x + 1.5;
        pdf.setFont("helvetica", "bold");
        pdf.setFontSize(6.8);
        pdf.setTextColor(255, 255, 255);
        pdf.text(fit(c.header, widths[i] - 3), tx, y + 4, { align: a });
        x += widths[i];
      });
      y += rowH + 0.6;
    };
    const draw = (cells: Cell[], fill?: [number, number, number], boldAll = false) => {
      if (fill) {
        pdf.setFillColor(...fill);
        pdf.rect(M, y, W - M * 2, rowH, "F");
      }
      let x = M;
      cells.forEach((c, i) => {
        const a = c.align ?? cols[i].align ?? "left";
        const tx = a === "right" ? x + widths[i] - 1.5 : a === "center" ? x + widths[i] / 2 : x + 1.5;
        pdf.setFont("helvetica", c.bold || boldAll ? "bold" : "normal");
        pdf.setFontSize(7);
        pdf.setTextColor(...(c.color ?? INK));
        pdf.text(fit(c.text, widths[i] - 3), tx, y + 3.9, { align: a });
        x += widths[i];
      });
      y += rowH;
    };
    head();
    rows.forEach((r, i) => {
      if (y + rowH > H - 14) {
        pdf.addPage();
        y = pageTitle(`${title} (continued)`, sub) + 1;
        head();
      }
      draw(cols.map((c) => { const v = c.cell(r); return typeof v === "string" ? { text: v } : v; }), i % 2 ? [245, 247, 250] : undefined);
    });
    if (total) {
      if (y + rowH > H - 14) { pdf.addPage(); y = pageTitle(`${title} (continued)`, sub) + 1; head(); }
      pdf.setDrawColor(...NAVY);
      pdf.line(M, y, W - M, y);
      draw(total, [228, 233, 245], true);
    }
    return y;
  }

  const { tripTotals: perTrip, truckTotals: kt, dataHealth: dh } = computed;
  // As the page counts them: a journey is one row, its way home inside it.
  const rt = computed.rowTotals;
  const tt: PlComputed["tripTotals"] = !rt ? perTrip : {
    ...perTrip, counted: rt.counted, grossTrips: rt.grossRows, diesel: rt.diesel, gross: rt.gross,
    truckExpenses: rt.truckExpenses, finalTrips: rt.judged, final: rt.final, profitable: rt.profitable,
    nonProfitable: rt.nonProfitable, profitablePct: rt.profitablePct, nonProfitablePct: rt.nonProfitablePct,
    unjudged: rt.unjudged, empty: rt.empty, finalAfterEmpty: rt.finalAfterEmpty,
  };
  const trips = computed.trips;
  const trucks = computed.trucks;
  const counted = trips.filter((t) => !t.excludedFromTotals);
  const emiFull = trucks.reduce((s, e) => s + (e.emiDetails ?? []).reduce((a, l) => a + l.fullForPeriod, 0), 0);

  // ── 1. Summary ───────────────────────────────────────────────────────────────
  let y = pageTitle(reportTitle, `${period} · Cost mode: ${mode} · Downloaded ${new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}${search ? ` · Search: "${search}" (only matching trips and trucks)` : ""}`);
  const boxW = (W - M * 2 - 8) / 2;
  const box = (x: number, title: string, question: string, lines: [string, string, Cell?][]) => {
    let by = y + 2;
    pdf.setFillColor(...NAVY);
    pdf.rect(x, by, boxW, 7, "F");
    text(title, x + 3, by + 4.8, { size: 9, bold: true, color: [255, 255, 255] });
    by += 11;
    by = para(question, x + 3, by, boxW - 6, 7.5, GREY) + 1;
    for (const [label, value, cell] of lines) {
      text(label, x + 3, by, { size: 8 });
      const c = cell ?? { text: value };
      text(c.text, x + boxW - 3, by, { size: 8, bold: c.bold ?? true, color: c.color, align: "right" });
      pdf.setDrawColor(230, 230, 230);
      pdf.line(x + 3, by + 1.6, x + boxW - 3, by + 1.6);
      by += 5.6;
    }
    return by;
  };
  const otherBox = (x: number, title: string, label: string, v: number | null) =>
    box(x, title, "In its own report — choose it, or \"Both\", under View.", [[label, "", signed(v)]]);
  const yTrips = !showTrips ? otherBox(M, "TRIP PROFITABILITY", "Profit after all costs (Rs.)", tt.final) : box(M, "TRIP PROFITABILITY", "Was each trip a good deal? Each trip at steady costs per km, whether the truck was busy or quiet that month.", [
    ["Trips counted", `${perTrip.counted}${tt.flagged ? ` (+${tt.flagged} under audit review)` : ""}`],
    ...(rt ? [[`Journeys: Import trips with their Return Loads and way home`, `${rt.journeys} (${rt.journeysWithReturnLoads} with Return Loads)`]] as [string, string, Cell?][] : []),
    ["Hire (Rs.)", money(tt.hire)],
    ["Trip expenses (Rs.)", money(tt.tripExpenses)],
    ["Diesel (Rs.)", money(tt.diesel)],
    ["Truck expenses: EMI, maintenance, tyres, AdBlue, documents (Rs.)", money(tt.truckExpenses)],
    [rt ? "Profit after all costs, journeys with their way home (Rs.)" : "Profit after all costs (Rs.)", "", signed(tt.final)],
    ...(tt.empty?.km > 0 ? [
      [`Empty running${rt ? " outside journeys" : ""}: ${Math.round(tt.empty.km).toLocaleString("en-IN")} km with no load, on the sheets and between them (Rs.)`, money(-tt.empty.cost)],
      ["Final profit after empty running (Rs.)", "", signed(tt.finalAfterEmpty)],
    ] as [string, string, Cell?][] : []),
    [rt ? "Profitable trips & journeys (a journey counts once)" : "Profitable trips", `${tt.profitable} of ${tt.finalTrips}`],
    [rt ? "Trips & journeys that can't be judged" : "Trips that can't be judged", String(tt.unjudged)],
  ]);
  const yTrucks = !showTrucks ? otherBox(M + boxW + 8, "TRUCK PROFITABILITY", "Profit after all costs (Rs.)", kt.net) : box(M + boxW + 8, "TRUCK PROFITABILITY", "What did each truck really make? The real bills: full EMI instalments (idle days too), actual repair bills and documents.", [
    ["Trucks", `${kt.trucks}${kt.idle ? ` (${kt.idle} with no trips)` : ""}`],
    ["Hire (Rs.)", money(kt.hire)],
    ["Trip expenses + diesel (Rs.)", money(kt.tripExpenses + kt.diesel)],
    ["Running costs: AdBlue, tyres, maintenance bills (Rs.)", money(kt.running)],
    ["EMI counted (Rs.)", `${money(trucks.reduce((s, e) => s + e.emiShare, 0))}${emiFull - trucks.reduce((s, e) => s + e.emiShare, 0) >= 1 ? ` of ${money(emiFull)} in full instalments` : ""}`],
    ["Documents (Rs.)", money(trucks.reduce((s, e) => s + e.documentShare, 0))],
    ["Profit after all costs (Rs.)", "", signed(kt.net)],
    ["Trucks that made a loss", `${kt.nonProfitable} of ${kt.trucks}`],
  ]);
  y = Math.max(yTrips, yTrucks) + 4;

  // Why the two tabs differ.
  const w = kt.whyDiffer;
  if (part === "both" && w && Math.abs(kt.net - w.tripsFinal) >= 1) {
    text("WHY THE TWO TABS DIFFER", M, y, { size: 9, bold: true, color: NAVY });
    y += 5;
    const lines: [string, number][] = [
      ["Trip Profitability: profit after all costs", w.tripsFinal],
      ["Empty running (km the sheets ran beyond the trips' own)", w.emptyRunning],
      ["Km between sheets (on no sheet; Empty run rows on Trip Profitability)", w.betweenSheets ?? 0],
      [`EMI not covered by trips (idle days, quiet months${w.idleTrucks ? `; ${w.idleTrucks} truck(s) had no trips` : ""})`, w.emi],
      ["Repairs above (or below) normal", w.maintenance],
      ["Documents", w.documents],
      [w.unjudgedReturnLoads ? `Return Loads in journeys (${w.unjudgedReturnLoads}) & trips with no km: their hire less expenses` : `Trips with no km on their sheet (${w.noKmTrips}): counted on Trucks only`, w.unjudged],
      ["Other", w.other],
      ["= Truck Profitability: profit after all costs", kt.net],
    ];
    for (const [label, v] of lines) {
      if (Math.abs(v) < 0.5 && !label.startsWith("=") && !label.startsWith("Trip Profitability")) continue;
      const strong = label.startsWith("=") || label.startsWith("Trip Profitability");
      text(label, M + 3, y, { size: 8, bold: strong });
      text(money(v), M + 160, y, { size: 8, bold: true, color: v < 0 ? RED : GREEN, align: "right" });
      y += 4.8;
    }
    y += 2;
  }

  // Worth knowing.
  const today = new Date().toISOString().slice(0, 10);
  const worth: string[] = [];
  if (endDate > today && startDate <= today) {
    const days = (a: string, b: string) => Math.round((new Date(`${b}T00:00:00`).getTime() - new Date(`${a}T00:00:00`).getTime()) / 86_400_000) + 1;
    worth.push(`The period isn't over: ${days(startDate, today)} of ${days(startDate, endDate)} days so far. On Truck Profitability, EMI and other costs count only up to today (${d(today)}).`);
  }
  if (dh.noKmTrips) worth.push(`${dh.noKmTrips} trip(s) have no km on their trip sheet, so Trip Profitability can't judge them (Truck Profitability still counts their hire).`);
  if (dh.noDieselTrips) worth.push(`${dh.noDieselTrips} trip(s) on ${dh.noDieselTrucks} truck(s) can't be judged: no diesel cost per km (needs 2+ fuel fills).`);
  if (dh.shortSheets) worth.push(`${dh.shortSheets} trip sheet(s) ran fewer km than their trips' Approx KM, so their trips are charged the sheet's km and no empty running is counted. Check the sheet's km or the Approx KM.`);
  if (dh.sheetGaps) worth.push(`${dh.sheetGaps} gap(s) of over ${km(dh.sheetGapMinKm)} km between one trip sheet's End KM and the truck's next Start KM (${km(dh.sheetGapKm)} km in all). They are counted as Empty run rows, up to ${km(dh.sheetGapMaxKm)} km each${dh.sheetGapsNotCounted ? `; ${dh.sheetGapsNotCounted} bigger one(s) (${km(dh.sheetGapNotCountedKm)} km) are left out - check those readings` : ""}.`);
  if (dh.kmIgnored) worth.push(`${dh.kmIgnored} trip(s) have an Approx KM that can't be right (${dh.kmIgnoredList.map((x) => `${x.tripCode}: ${km(x.km)} km`).join(", ")}). They are charged their route's or sheet's km instead. Fix the Approx KM on the booking.`);
  if (dh.fuelOffTrucks) worth.push(`${dh.fuelOffTrucks} truck(s) bought more than ${dh.fuelOffPct}% more or less diesel than estimated from their km (${dh.fuelOffList.map((x) => `${x.truckId} ${x.diffPct != null ? `${x.diffPct > 0 ? "+" : ""}${x.diffPct.toFixed(1)}%` : ""}`).join(", ")}). Check the fuel entries, the mileage or the trip sheets' km.`);
  if (dh.documentsWithoutCost) worth.push(`${dh.documentsWithoutCost} document(s) have an expiry date but no cost entered, so they count as Rs. 0.`);
  if (worth.length) {
    if (y > H - 30) { pdf.addPage(); y = pageTitle(reportTitle) + 2; }
    text("WORTH KNOWING", M, y, { size: 9, bold: true, color: [197, 90, 17] });
    y += 5;
    worth.forEach((s, i) => { y = para(`${i + 1}. ${s}`, M + 3, y, W - M * 2 - 6, 8); });
  }

  // ── 2. Trucks ────────────────────────────────────────────────────────────────
  if (showTrucks) {
  pdf.addPage();
  const truckSub = "The real bills. Empty KM: no load, on the sheets and between them (% of all km). Diesel vs est.: red if over 15% off. EMI *: see the notes below.";
  y = pageTitle("Truck Profitability", truckSub) + 1;
  const partEmi = (e: (typeof trucks)[number]) => (e.emiDetails ?? []).reduce((s, l) => s + l.fullForPeriod, 0) - e.emiShare >= 1;
  const truckCols: Column<(typeof trucks)[number]>[] = [
    { header: "Truck", width: 30, cell: (e) => `${e.truckId} · ${e.registrationNumber || ""}${e.disposal ? ` (${e.disposal})` : ""}` },
    { header: "Trips", width: 10, align: "center", cell: (e) => (e.tripCount ? String(e.tripCount) : "Idle") },
    { header: "KM", width: 13, align: "right", cell: (e) => km(e.totalKm) },
    { header: "Empty KM", width: 17, align: "right", cell: (e) => {
      const k = e.money.kmParts;
      const v = k ? k.empty + k.between : 0;
      return v > 0 ? `${km(v)}${k?.emptyPct != null ? ` (${k.emptyPct.toFixed(0)}%)` : ""}` : "-";
    } },
    { header: "Diesel vs est.", width: 15, align: "right", cell: (e) => {
      const f = e.money.fuelCheck;
      if (!f || f.diffPct == null) return "-";
      return { text: `${f.diffPct > 0 ? "+" : ""}${f.diffPct.toFixed(1)}%`, align: "right", color: f.off ? RED : undefined, bold: f.off };
    } },
    { header: "Hire", width: 20, align: "right", cell: (e) => money(e.totalHireAmount) },
    { header: "Trip Exp.", width: 18, align: "right", cell: (e) => money(e.tripExpenses) },
    { header: "Diesel", width: 18, align: "right", cell: (e) => money(e.money.diesel) },
    { header: "AdBlue+Tyres", width: 17, align: "right", cell: (e) => money((e.money.adblue ?? 0) + (e.money.tyres ?? 0)) },
    { header: "Maintenance", width: 18, align: "right", cell: (e) => money(e.maintenanceExpenses) },
    { header: "EMI", width: 18, align: "right", cell: (e) => `${money(e.emiShare)}${partEmi(e) ? "*" : ""}` },
    { header: "Documents", width: 15, align: "right", cell: (e) => money(e.documentShare) },
    { header: "Net Profit", width: 20, align: "right", cell: (e) => signed(e.money.net) },
  ];
  const sum = (f: (e: (typeof trucks)[number]) => number) => trucks.reduce((s, e) => s + f(e), 0);
  y = table(trucks, truckCols, [
    { text: `TOTAL (${trucks.length} trucks)`, bold: true }, { text: String(kt.trips), align: "center" }, { text: km(kt.km), align: "right" },
    { text: km(sum((e) => (e.money.kmParts?.empty ?? 0) + (e.money.kmParts?.between ?? 0))), align: "right" }, { text: "" },
    { text: money(kt.hire), align: "right" }, { text: money(kt.tripExpenses), align: "right" }, { text: money(kt.diesel), align: "right" },
    { text: money(sum((e) => (e.money.adblue ?? 0) + (e.money.tyres ?? 0))), align: "right" },
    { text: money(sum((e) => e.maintenanceExpenses)), align: "right" }, { text: money(sum((e) => e.emiShare)), align: "right" },
    { text: money(sum((e) => e.documentShare)), align: "right" }, signed(kt.net),
  ], y, "Truck Profitability", truckSub);
  // Where the rest of the EMI is, for each * above.
  const notes = trucks.flatMap((e) => (e.emiDetails ?? []).flatMap((l) => l.uncounted.map((g) =>
    `${e.registrationNumber || e.truckId}: Rs. ${money(g.amount)} of ${l.emiName.replace(/\s/g, "").toUpperCase() === (e.registrationNumber || "").replace(/\s/g, "").toUpperCase() ? "its" : `${l.emiName}'s`} EMI for ${d(g.from)} to ${d(g.to)} isn't charged here — ${{
      future: "those days haven't come yet; it's charged as they pass", outside: "those days are outside the dates picked",
      loan_start: "the loan hadn't started yet", loan_end: "the loan had already ended", sold: "the truck had left the fleet",
    }[g.reason]}.`)));
  if (notes.length) {
    y += 4;
    if (y > H - 20) { pdf.addPage(); y = pageTitle("Truck Profitability (continued)", truckSub) + 2; }
    text("* EMI for days outside this report (not charged here, nothing is missing)", M, y, { size: 8, bold: true, color: NAVY });
    y += 4.5;
    for (const n of notes) {
      if (y > H - 14) { pdf.addPage(); y = pageTitle("Truck Profitability (continued)", truckSub) + 2; }
      y = para(n, M + 2, y, W - M * 2 - 4, 7, GREY);
    }
  }

  }

  // ── 3. Trips ─────────────────────────────────────────────────────────────────
  if (showTrips) {
  pdf.addPage();
  const tripSub = "Each trip at steady costs per km. Truck expenses = EMI, maintenance, tyres, AdBlue and documents for the trip's km.";
  y = pageTitle("Trip Profitability", tripSub) + 1;
  const reason = (t: (typeof trips)[number]) =>
    t.excludedFromTotals ? "Under review" : t.totalKm <= 0 ? "No km" : t.money.dieselRate == null ? "No diesel rate" : "Can't judge";
  type T = (typeof trips)[number];
  // A journey's trips and its own empty runs are listed right under it (inner).
  type Row = (TripOrEmpty<T> & { inner?: boolean }) | { kind: "journey"; j: PlJourney };
  type Item = { kind: "trip"; t: T; tripCode: string; day: string; id: number } | { kind: "journey"; j: PlJourney; tripCode: string; day: string; id: number };
  const journeys = rt ? computed.journeys ?? [] : [];
  const membersOf = new Map<number, T[]>();
  for (const t of trips) if (rt && t.journeyId != null) membersOf.set(t.journeyId, [...(membersOf.get(t.journeyId) ?? []), t]);
  const items: Item[] = [
    ...trips.filter((t) => !rt || t.journeyId == null || !membersOf.has(t.journeyId))
      .map((t): Item => ({ kind: "trip", t, tripCode: t.tripCode, day: t.tripDate, id: t.tripId ?? 0 })),
    ...journeys.filter((j) => membersOf.has(j.tripId)).map((j): Item => ({ kind: "journey", j, tripCode: j.tripCode, day: j.tripDate, id: j.tripId })),
  ].sort((a, b) => a.day.localeCompare(b.day) || a.id - b.id);
  const loose = (computed.empties ?? []).filter((x) => !rt || x.journeyId == null);
  const top = withEmpty && loose.length ? placeEmpties(items, loose, "asc") : items.map((t) => ({ kind: "trip" as const, t }));
  const rowsOut: Row[] = top.flatMap((r): Row[] => {
    if (r.kind === "empty") return [r];
    const it = r.t;
    if (it.kind === "trip") return [{ kind: "trip", t: it.t }];
    const j = it.j;
    const order = (t: T) => { const i = j.tripIds.indexOf(t.tripId ?? -1); return i < 0 ? 99 : i; };
    const mine = [...(membersOf.get(j.tripId) ?? [])].sort((a, b) => order(a) - order(b));
    const own = (computed.empties ?? []).filter((x) => x.journeyId === j.tripId);
    return [{ kind: "journey", j }, ...placeEmpties(mine, own, "asc").map((c) => ({ ...c, inner: true }))];
  });
  const JOURNEY: [number, number, number] = [27, 43, 94];
  const EMPTY: [number, number, number] = [130, 90, 20];
  const src = (t: T): Cell => t.kmIgnored
    ? { text: "Approx ignored", color: RED, bold: true }
    : { text: t.kmSource === "approx" ? "Approx KM" : t.kmSource === "route" ? "Route" : "Trip sheet", color: t.kmSource === "sheet" ? GREY : undefined };
  const tripCols: Column<Row>[] = [
    { header: "Trip", width: 24, cell: (r) => r.kind === "journey"
      ? { text: `${r.j.tripCode} · Journey · ${d(r.j.tripDate)}`, color: JOURNEY, bold: true }
      : r.kind === "empty"
      ? { text: `${r.inner ? "   " : ""}Empty run · ${d(r.x.tripDate)}`, color: EMPTY, bold: true }
      : `${r.inner ? "   " : ""}${r.t.tripCode || "-"} · ${d(r.t.tripDate)}` },
    { header: "Truck", width: 24, cell: (r) => (r.kind === "journey" ? `${r.j.truckId} · ${r.j.registrationNumber || ""}`
      : r.kind === "empty" ? `${r.x.truckId} · ${r.x.registrationNumber || ""}` : `${r.t.truckId} · ${r.t.registrationNumber || ""}`) },
    { header: "Route", width: 44, cell: (r) => {
      if (r.kind === "journey") {
        const n = r.j.returnLoads;
        return { text: `${r.j.tripCodes.length} trip${r.j.tripCodes.length === 1 ? "" : "s"}: ${n ? `+ ${n} Return Load${n === 1 ? "" : "s"}` : "no Return Load"}, way home included`, color: JOURNEY, bold: true };
      }
      if (r.kind === "trip") return r.t.fromLocation && r.t.toLocation ? `${r.t.fromLocation} -> ${r.t.toLocation}` : "-";
      const x = r.x;
      const leg = emptyLegs(x).map((l) => `${l.from || "?"} -> ${l.to || "back to base / not explained"}`).join(" + ");
      return { text: x.kind === "between" ? `${leg} (after ${x.trips[0]})` : `${leg} (sheet of ${x.tripCode})`, color: EMPTY };
    } },
    { header: "KM", width: 11, align: "right", cell: (r) => (r.kind === "journey" ? { text: km(r.j.km), align: "right", bold: true }
      : r.kind === "empty" ? { text: km(r.x.km), align: "right", color: EMPTY } : km(r.t.totalKm)) },
    { header: "KM from", width: 14, cell: (r) => (r.kind === "journey" ? { text: "Its trip sheets", color: JOURNEY }
      : r.kind === "empty" ? { text: r.x.kind === "between" ? "Odometer gap" : "Sheet - trips", color: EMPTY } : src(r.t)) },
    { header: "Hire", width: 16, align: "right", cell: (r) => r.kind === "journey" ? { text: money(r.j.hire), align: "right", bold: true, color: r.j.excludedFromTotals ? GREY : undefined }
      : r.kind === "empty" ? { text: "0.00", align: "right", color: GREY }
      : { text: money(r.t.hireAmount), align: "right", color: r.t.excludedFromTotals || r.inner ? GREY : undefined } },
    { header: "Expenses", width: 15, align: "right", cell: (r) => r.kind === "journey" ? { text: money(r.j.tripExpenses), align: "right", bold: true, color: r.j.excludedFromTotals ? GREY : undefined }
      : r.kind === "empty" ? { text: "0.00", align: "right", color: GREY }
      : { text: money(r.t.totalExpense), align: "right", color: r.t.excludedFromTotals || r.inner ? GREY : undefined } },
    { header: "Diesel", width: 15, align: "right", cell: (r) => (r.kind === "journey" ? (r.j.excludedFromTotals ? "-" : money(r.j.money.diesel))
      : r.kind === "empty" ? money(r.x.diesel) : r.t.excludedFromTotals ? "-" : money(r.t.money.diesel)) },
    { header: "Truck Exp.", width: 15, align: "right", cell: (r) => (r.kind === "journey" ? (r.j.excludedFromTotals ? "-" : money(r.j.money.truckExpenses))
      : r.kind === "empty" ? money(r.x.truckExpenses) : r.t.excludedFromTotals ? "-" : money(r.t.money.truckExpenses)) },
    { header: "Final Profit", width: 19, align: "right", cell: (r) => {
      if (r.kind === "journey") return !r.j.excludedFromTotals && r.j.money.finalProfit != null ? signed(r.j.money.finalProfit)
        : { text: r.j.excludedFromTotals ? "Under review" : "Can't judge", align: "right", color: GREY };
      if (r.kind === "trip" && r.inner && r.t.totalKm <= 0) return { text: "In journey's km", align: "right", color: GREY };
      if (r.kind === "empty") return r.x.finalProfit != null && !r.x.excludedFromTotals ? signed(r.x.finalProfit) : { text: r.x.excludedFromTotals ? "Under review" : "No rates", align: "right", color: GREY };
      const t = r.t;
      return !t.excludedFromTotals && t.money.finalProfit != null ? signed(t.money.finalProfit) : { text: reason(t), align: "right", color: GREY };
    } },
  ];
  const e = tt.empty;
  const inRows = withEmpty && e?.km > 0;
  y = table(rowsOut, tripCols, [
    { text: inRows ? "TOTAL incl. empty" : `TOTAL · ${perTrip.counted} counted`, bold: true }, { text: "" }, { text: "" },
    { text: km((rt ? rt.empty.loadedKm : counted.reduce((s, t) => s + t.totalKm, 0)) + (inRows ? e.km : 0)), align: "right" }, { text: "" },
    { text: money(tt.hire), align: "right" }, { text: money(tt.tripExpenses), align: "right" },
    { text: money(tt.diesel + (inRows ? e.diesel : 0)), align: "right" },
    { text: money(tt.truckExpenses + (inRows ? e.truckExpenses : 0)), align: "right" }, signed(inRows ? tt.finalAfterEmpty : tt.final),
  ], y, "Trip Profitability", tripSub);
  if (e?.km > 0) {
    y += 4;
    if (y > H - 16) { pdf.addPage(); y = pageTitle("Trip Profitability (continued)", tripSub) + 2; }
    y = para(inRows
      ? `Empty runs${rt ? " outside journeys" : ""} (${km(e.km)} km with no load: on the sheets beyond the trips' own, and between sheets) are rows of this list and in the TOTAL: Rs. ${money(e.cost)}. Each sits where it was run.`
      : `Not listed: empty running${rt ? " outside journeys" : ""}, ${km(e.km)} km with no load (on the sheets beyond the trips' own, and between sheets), costing Rs. ${money(e.cost)}. Final profit after it: Rs. ${money(tt.finalAfterEmpty)}. Tick "Include empty runs" on the page to list them here.`,
      M + 2, y, W - M * 2, 7, GREY);
  }
  if (rt && rt.journeys) {
    y += 4;
    if (y > H - 16) { pdf.addPage(); y = pageTitle("Trip Profitability (continued)", tripSub) + 2; }
    y = para(`A Journey is an Import trip with the Return Loads linked after it and every km of its own trip sheets (the way to each pickup and the way home). Its line holds the money; the lines under it show its parts and are not added again.`,
      M + 2, y, W - M * 2, 7, GREY);
  }
  if (tt.flagged) {
    y += 4;
    para(`${tt.flagged} trip(s) under audit review are listed in grey but left out of every total until the review is done.`, M + 2, y, W - M * 2, 7, GREY);
  }

  }

  // Page numbers on every page.
  const n = pdf.getNumberOfPages();
  for (let i = 1; i <= n; i++) {
    pdf.setPage(i);
    text(`Page ${i} of ${n}`, W - M, H - 6, { size: 7, color: GREY, align: "right" });
    text(`${COMPANY} · ${reportTitle} · ${period}`, M, H - 6, { size: 7, color: GREY });
  }
  const name = `${filename.replace(/\.xlsx$/i, "")}.pdf`;
  if (deliver) deliver(pdf, name);
  else { trackExport(name); pdf.save(name); }
}
