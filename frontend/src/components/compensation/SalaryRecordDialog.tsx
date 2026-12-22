"use client";
import { cargoLabel } from "@/lib/trip-data";

import { useEffect, useState, useMemo } from "react";
import { RiInformationLine as Info, RiCloseLine as X, RiDownloadLine as Download, RiBookOpenLine as BookOpen } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { tripsApi } from "@/lib/api";
import type { Trip } from "@/types/trip";
import type { TripSheetData } from "@/types/trip-sheet";
import type { Truck } from "@/types/truck";
import type { CompensationPerson } from "./CompensationTable";

import { EmptyState } from "@/components/ui/EmptyState";
import { PagedTbody } from "@/components/ui/PagedTbody";
type Props = {
  open: boolean;
  onClose: () => void;
  driver: CompensationPerson | null;
  trips: Trip[];
  trucks: Truck[];
  /** Opens Driver Compensation's "How is this Calculated?" guide on this record's tab. */
  onShowGuide?: () => void;
  /** The page's date range: the record opens filtered to it (blank: the usual default). */
  rangeFrom?: string;
  rangeTo?: string;
};

type FilterMode = "all" | "thisMonth" | "custom";

const fmtCur = (v: number) =>
  `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// PDF-safe number (jsPDF Helvetica cannot render the ₹ glyph)
const fmtNum = (v: number) =>
  v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fmtDate(d: string) {
  if (!d) return "—";
  const [y, m, day] = d.split("-");
  return `${day}/${m}/${y}`;
}

function thisMonthRange(): { from: string; to: string } {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const last = new Date(y, now.getMonth() + 1, 0).getDate();
  return { from: `${y}-${m}-01`, to: `${y}-${m}-${String(last).padStart(2, "0")}` };
}

type Row = {
  tripId: string;
  driverName: string;
  truckReg: string;
  truckBranch: string;
  containerSpec: string;
  containerNo: string;
  bookingDate: string;
  tripCategory: string;
  cargoClassification: string;
  origin: string;
  destination: string;
  liftOnOff: number;
  totalExpenses: number;
  totalAdvance: number;
  outstandingAdvance: number;
  hireAmount: number;
  driverCompensationType: string;
  regularPay: number;
  netPayable: number;
  completedDate: string;
  hasSheet: boolean;
  // RETURN TRIP only: batta is normally paid beforehand, so it's excluded from
  // Total Net Payable by default — unless the Commercial Manager explicitly
  // marked it applicable (still owed) on the trip itself.
  excludedFromTotal: boolean;
};

export function SalaryRecordDialog({ open, onClose, driver, trips, trucks, onShowGuide, rangeFrom, rangeTo }: Props) {
  const [sheets, setSheets] = useState<Map<string, TripSheetData>>(new Map());
  const [loading, setLoading] = useState(false);

  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [showFormulas, setShowFormulas] = useState(false);

  const driverTrips = useMemo(
    () =>
      trips.filter(
        (t) => driver && t.driverId === (driver.driverId ?? driver.id) && (t as any).hasSheet
      ),
    [trips, driver]
  );

  useEffect(() => {
    if (!open || !driver || driverTrips.length === 0) return;
    setLoading(true);
    setSheets(new Map());
    // One bulk request for the driver's trips instead of one per trip.
    tripsApi.getSheetsBulk(driverTrips.map((t) => t.id))
      .then(setSheets)
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [open, driver?.id]);

  useEffect(() => {
    if (open) {
      // Opened from Driver Compensation: the page's date range (client, 2026-12-21).
      setFilterMode(rangeFrom || rangeTo ? "custom" : "all");
      setCustomFrom(rangeFrom ?? "");
      setCustomTo(rangeTo ?? "");
    }
  }, [open]);

  const allRows = useMemo<Row[]>(
    () =>
      driverTrips.map((t) => {
        const sheet = sheets.get(t.id);
        const truck = trucks.find((tr) => tr.truckId === t.vehicleId);

        const liftOnOff = parseFloat(sheet?.liftOnOffExpense ?? "0") || 0;
        const totalExpenses = parseFloat(sheet?.driverExpensesTotal ?? "0") || 0;
        const totalAdvance = parseFloat(sheet?.driverAdvanceAmount ?? "0") || 0;
        const outstandingAdvance = totalAdvance - totalExpenses;
        const hireAmount = parseFloat(sheet?.hireAmount ?? t.transportHireAmount ?? "0") || 0;
        // Regular Pay is pulled directly from the trip's own Driver Batta Amount
        // (Trip Assignment form → Driver Compensation section), falling back to the
        // trip sheet's driverPay only if that trip-level field is somehow blank.
        // That field already applies whichever compensation type (Normal / Default /
        // Custom) was used at assignment time, so it's more accurate than
        // recomputing a branch % here — no need to re-derive it independently.
        const regularPay = parseFloat(t.driverAdvanceAmount || sheet?.driverPay || "0") || 0;
        // RETURN TRIP not marked batta-applicable: batta isn't paid (it rode
        // along with the outbound trip) — but leftover advance is still deducted.
        const excludedFromTotal = t.tripCategory === "RETURN TRIP" && !t.isBattaApplicable;
        const netPayable = (excludedFromTotal ? 0 : regularPay) - outstandingAdvance;

        const containerNo =
          t.containerSpecification === "2 X 20 FEET CONTAINERS"
            ? [t.containerNumber1, t.containerNumber2].filter(Boolean).join(" / ")
            : t.containerNumber;

        return {
          tripId: t.tripId,
          driverName: driver?.name ?? "—",
          truckReg: t.truckRegistration ?? "—",
          truckBranch: truck?.branchRegisteredTo || "—",
          containerSpec: t.containerSpecification || "—",
          containerNo: containerNo || "—",
          bookingDate: t.bookingCreatedDate ?? "",
          tripCategory: t.tripCategory || "—",
          cargoClassification: t.cargoClassification || "—",
          origin: t.origin || "—",
          destination: t.destination || "—",
          liftOnOff,
          totalExpenses,
          totalAdvance,
          outstandingAdvance,
          hireAmount,
          driverCompensationType: t.driverCompensationType || "—",
          regularPay,
          netPayable,
          completedDate: sheet?.tripCompletedDate ?? "",
          hasSheet: !!sheet,
          excludedFromTotal,
        };
      }),
    [driverTrips, sheets, trucks, driver]
  );

  const rows = useMemo<Row[]>(() => {
    if (filterMode === "all") return allRows;

    const { from, to } =
      filterMode === "thisMonth" ? thisMonthRange() : { from: customFrom, to: customTo };

    if (!from && !to) return allRows;

    return allRows.filter((r) => {
      if (!r.completedDate) return false;
      if (from && r.completedDate < from) return false;
      if (to && r.completedDate > to) return false;
      return true;
    });
  }, [allRows, filterMode, customFrom, customTo]);

  // RETURN TRIP rows are still fully calculated (Regular Pay, Net Payable, everything) so
  // they're visible in the table and exports, but by default they don't count toward what's
  // actually paid out — a return trip's batta is normally paid beforehand, riding along with
  // the outbound trip's pay, not separately compensated. If the Commercial Manager marked
  // "Is Batta Applicable" = Yes on that trip (still owed), it's included instead. Excluding
  // here is the single source of truth: PDF/Excel/summary/the "Record Salary Payment" button
  // all derive from this one total.
  // Every row counts: on a batta-excluded return trip netPayable is already
  // just the outstanding advance being deducted (its batta is left out above).
  const totalNetPayable = rows.reduce((sum, r) => sum + r.netPayable, 0);

  function filterLabel(): string {
    if (filterMode === "all") return "All Trips";
    if (filterMode === "thisMonth") {
      const { from, to } = thisMonthRange();
      return `This Month (${fmtDate(from)} – ${fmtDate(to)})`;
    }
    if (customFrom || customTo) return `${fmtDate(customFrom) || "Start"} – ${fmtDate(customTo) || "End"}`;
    return "Custom Range";
  }

  async function downloadPdf() {
    const { default: jsPDF } = await import("jspdf");
    const pdf = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();
    const marginX = 12;
    let y = 16;

    // Header block
    pdf.setFillColor(238, 242, 255);
    pdf.rect(0, 0, pageW, 28, "F");
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(16);
    pdf.setTextColor(40, 40, 120);
    pdf.text(`Trip Salary Record — ${driver?.name ?? ""}`, marginX, 12);
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(9);
    pdf.setTextColor(80, 80, 80);
    pdf.text(`Date Range: ${filterLabel()}     Trips: ${rows.length}     (All amounts in Rs)`, marginX, 20);
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9);
    pdf.setTextColor(30, 100, 30);
    pdf.text(`Total Net Payable (Rs): ${fmtNum(totalNetPayable)}`, pageW - marginX, 20, { align: "right" });
    y = 34;

    // All columns from the on-screen table (amounts flagged for Rs)
    type Col = { label: string; w: number; align: "left" | "right"; amt?: boolean };
    const cols: Col[] = [
      { label: "Trip ID",        w: 22, align: "left"  },
      { label: "Truck Reg",      w: 20, align: "left"  },
      { label: "Branch",         w: 16, align: "left"  },
      { label: "Container Spec", w: 22, align: "left"  },
      { label: "Container No",   w: 22, align: "left"  },
      { label: "Booking Date",   w: 18, align: "left"  },
      { label: "Trip Category",  w: 20, align: "left"  },
      { label: "Cargo Type",     w: 18, align: "left"  },
      { label: "Origin",         w: 18, align: "left"  },
      { label: "Destination",    w: 18, align: "left"  },
      { label: "Lift On/Off",    w: 18, align: "right", amt: true },
      { label: "Total Expenses", w: 18, align: "right", amt: true },
      { label: "Total Advance",  w: 18, align: "right", amt: true },
      { label: "Outstanding",    w: 18, align: "right", amt: true },
      { label: "Hire Amount",    w: 18, align: "right", amt: true },
      { label: "Regular Pay",    w: 16, align: "right", amt: true },
      { label: "Net Payable",    w: 18, align: "right", amt: true },
    ];
    const totalColW = cols.reduce((s, c) => s + c.w, 0);
    const scale = (pageW - marginX * 2) / totalColW;
    const scaledCols = cols.map((c) => ({
      ...c,
      w: c.w * scale,
      // append (Rs) to amount headers, then wrap into lines that fit the column
      lines: pdf.splitTextToSize(c.amt ? `${c.label} (Rs)` : c.label, c.w * scale - 2) as string[],
    }));

    const hdrLines = Math.max(...scaledCols.map((c) => c.lines.length));
    const hdrH = hdrLines * 3 + 3;
    const rowH = 6;

    const drawHeader = () => {
      pdf.setFillColor(220, 225, 255);
      pdf.rect(marginX, y, pageW - marginX * 2, hdrH, "F");
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(6);
      pdf.setTextColor(50, 50, 110);
      let x = marginX;
      scaledCols.forEach((col) => {
        const tx = col.align === "right" ? x + col.w - 1.5 : x + 1.5;
        col.lines.forEach((ln, li) => {
          pdf.text(ln, tx, y + 3.5 + li * 3, { align: col.align });
        });
        x += col.w;
      });
      y += hdrH;
      pdf.setTextColor(30, 30, 30);
    };

    drawHeader();

    rows.forEach((row, idx) => {
      if (y + rowH > pageH - 16) {
        pdf.addPage();
        y = 14;
        drawHeader();
      }
      if (idx % 2 === 0) {
        pdf.setFillColor(248, 249, 255);
        pdf.rect(marginX, y, pageW - marginX * 2, rowH, "F");
      }
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(6);
      const cells: string[] = [
        row.tripId,
        row.truckReg,
        row.truckBranch,
        row.containerSpec,
        row.containerNo,
        fmtDate(row.bookingDate),
        row.tripCategory,
        row.cargoClassification,
        row.origin,
        row.destination,
        row.hasSheet ? fmtNum(row.liftOnOff)        : "—",
        row.hasSheet ? fmtNum(row.totalExpenses)    : "—",
        row.hasSheet ? fmtNum(row.totalAdvance)     : "—",
        row.hasSheet ? fmtNum(row.outstandingAdvance) : "—",
        row.hasSheet ? fmtNum(row.hireAmount)       : "—",
        row.hasSheet ? fmtNum(row.regularPay)       : "—",
        row.hasSheet ? fmtNum(row.netPayable)       : "—",
      ];
      let x = marginX;
      cells.forEach((cell, ci) => {
        const col = scaledCols[ci];
        const text = pdf.splitTextToSize(String(cell), col.w - 2)[0] ?? "";
        const tx = col.align === "right" ? x + col.w - 1.5 : x + 1.5;
        pdf.text(text, tx, y + 4, { align: col.align });
        x += col.w;
      });
      y += rowH;
    });

    // Footer total bar
    y += 4;
    pdf.setFillColor(220, 245, 220);
    pdf.rect(marginX, y, pageW - marginX * 2, 9, "F");
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9);
    pdf.setTextColor(20, 100, 20);
    pdf.text("Total Net Payable (Rs)", marginX + 2, y + 6);
    pdf.text(fmtNum(totalNetPayable), pageW - marginX - 2, y + 6, { align: "right" });

    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-");
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(7);
    pdf.setTextColor(160);
    pdf.text(`Generated on ${today} | Canaan Global`, marginX, pageH - 5);
    pdf.save(`Salary_Record_${(driver?.name ?? "Driver").replace(/\s+/g, "_")}_${filterMode}.pdf`);
  }

  async function downloadExcel() {
    const { utils, writeFile } = await import("xlsx");
    const data = rows.map((row) => ({
      "Trip ID": row.tripId,
      "Truck Reg": row.truckReg,
      "Branch": row.truckBranch,
      "Container Spec": row.containerSpec,
      "Container No": row.containerNo,
      "Booking Date": fmtDate(row.bookingDate),
      "Trip Category": row.tripCategory,
      "Cargo Type": row.cargoClassification,
      "Origin": row.origin,
      "Destination": row.destination,
      "Lift On/Off (Rs)": row.hasSheet ? row.liftOnOff : "—",
      "Total Expenses (Rs)": row.hasSheet ? row.totalExpenses : "—",
      "Total Advance (Rs)": row.hasSheet ? row.totalAdvance : "—",
      "Outstanding (Rs)": row.hasSheet ? row.outstandingAdvance : "—",
      "Hire Amount (Rs)": row.hasSheet ? row.hireAmount : "—",
      "Regular Pay (Rs)": row.hasSheet ? row.regularPay : "—",
      "Net Payable (Rs)": row.hasSheet ? row.netPayable : "—",
    }));
    data.push({ "Trip ID": "Total Net Payable (Rs)", "Net Payable (Rs)": totalNetPayable } as (typeof data)[number]);
    const ws = utils.json_to_sheet(data);
    const wb = utils.book_new();
    utils.book_append_sheet(wb, ws, "Trip Salary Record");
    writeFile(wb, `Salary_Record_${(driver?.name ?? "Driver").replace(/\s+/g, "_")}_${filterMode}.xlsx`);
  }

  const filterBubble = (label: string, mode: FilterMode) => (
    <button
      type="button"
      onClick={() => setFilterMode(mode)}
      className={`rounded-full px-3 py-1 text-caption-1-semibold transition-colors ${
        filterMode === mode
          ? "bg-purple-solid text-on-solid shadow-sm"
          : "border border-border-button-default bg-background-primary-default text-text-secondary hover:bg-fill-2"
      }`}
    >
      {label}
    </button>
  );

  const thClass = "px-3 py-2.5 text-caption-2-semibold text-text-secondary whitespace-nowrap text-left";
  const thRClass = `${thClass} text-right`;

  function OutstandingCell({ v }: { v: number }) {
    if (!v && v !== 0) return <span className="text-text-tertiary">—</span>;
    if (v > 0)
      return <span className="font-semibold text-warning-text">{fmtCur(v)}</span>;
    if (v < 0)
      return <span className="font-semibold text-danger-text">{fmtCur(v)}</span>;
    return <span className="text-text-tertiary">₹0.00</span>;
  }

  function NetPayableCell({ v }: { v: number }) {
    if (v > 0)
      return <span className="font-semibold text-success-text">{fmtCur(v)}</span>;
    if (v < 0)
      return <span className="font-semibold text-danger-text">{fmtCur(v)}</span>;
    return <span className="font-semibold text-text-secondary">₹0.00</span>;
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Trip Salary Record — ${driver?.name ?? ""}`}
      className="w-[95vw] max-w-[95vw] h-[90vh]"
      headerRight={onShowGuide ? (
        <button
          type="button"
          onClick={onShowGuide}
          className="flex items-center gap-1.5 rounded-full border border-separator-border bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-text-secondary transition-colors hover:border-border-button-default hover:bg-fill-2 hover:text-text-primary"
        >
          <BookOpen className="h-3.5 w-3.5" />
          Full guide
        </button>
      ) : undefined}
    >
      {/* Filter row */}
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {filterBubble("All", "all")}
          {filterBubble("This Month", "thisMonth")}
          {filterBubble("Custom Range", "custom")}
          {filterMode === "custom" && (
            <div className="flex items-center gap-2 text-sm">
              <DatePickerInput
                value={customFrom}
                onChange={(v) => setCustomFrom(v)}
                className="rounded-lg border border-border-button-default px-3 py-1.5 text-sm text-text-primary focus:border-purple-border-strong focus:outline-none"
              />
              <span className="text-text-tertiary">→</span>
              <DatePickerInput
                value={customTo}
                onChange={(v) => setCustomTo(v)}
                className="rounded-lg border border-border-button-default px-3 py-1.5 text-sm text-text-primary focus:border-purple-border-strong focus:outline-none"
              />
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={rows.length === 0}
            onClick={downloadPdf}
            className="inline-flex items-center gap-1.5 rounded-full border border-success-border-strong bg-success-surface px-3.5 py-1.5 text-caption-1-semibold text-success-text shadow-sm transition hover:bg-success-surface-strong disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            Download PDF
          </button>
          <button
            type="button"
            disabled={rows.length === 0}
            onClick={downloadExcel}
            className="inline-flex items-center gap-1.5 rounded-full border border-success-border-strong bg-success-surface px-3.5 py-1.5 text-caption-1-semibold text-success-text shadow-sm transition hover:bg-success-surface-strong disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            Download Excel
          </button>
          <button
            type="button"
            onClick={() => setShowFormulas((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-caption-1-semibold shadow-sm transition ${
              showFormulas
                ? "border-purple-border-strong bg-purple-solid text-on-solid "
                : "border-separator-border bg-background-primary-default text-text-secondary hover:border-purple-border-strong hover:text-purple-text"
            }`}
          >
            {showFormulas ? <X className="h-3 w-3" /> : <Info className="h-3 w-3" />}
            {showFormulas ? "Close" : "How is this calculated?"}
          </button>
        </div>
      </div>

      {/* Formula reference panel */}
      {showFormulas && (
        <div className="mb-4 overflow-hidden rounded-2xl border border-separator-border bg-background-primary-default shadow-sm">

          {/* Panel header */}
          <div className="flex items-center gap-3 border-b border-separator-border bg-fill-1 px-5 py-3.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-purple-surface-strong">
              <Info className="h-4 w-4 text-purple-text" />
            </span>
            <div>
              <p className="text-body-semibold text-text-primary">Column Calculation Reference</p>
              <p className="text-[11px] text-text-tertiary">How every value in the table is sourced or computed</p>
            </div>
          </div>

          <div className="overflow-x-auto">
            <div className="min-w-[560px]">

              {/* ── Section 1: Auto-fetched ── */}
              <div className="flex items-center gap-2 border-b border-separator-border bg-teal-surface/60 px-5 py-2">
                <span className="h-2 w-2 rounded-full bg-teal-solid" />
                <p className="text-caption-2-semibold text-teal-text">Auto-fetched from trip data</p>
              </div>
              {(
                [
                  ["Trip ID",         "Unique booking reference number for the trip"],
                  ["Driver",          "Driver assigned to this trip"],
                  ["Truck Reg",       "Registration number of the assigned truck"],
                  ["Branch",          "Branch this truck belongs to — pulled from Truck Master (e.g. Chennai / Tuticorin)"],
                  ["Container Spec",  "Container size / type: 20 FT · 40 FT · 2×20 FT · Open Load"],
                  ["Container No",    "Container number(s) — for 2×20 FT both numbers are shown separated by /"],
                  ["Booking Date",    "Date the booking was created"],
                  ["Trip Category",   "LOCAL · LOCAL CFS · IMPORT / EXPORT TRIP (OUTSTATION) · SHIFTING · RETURN LOAD (AFTER IMPORT)"],
                  ["Cargo Type",      "IMPORT · EXPORT · EMPTY · CFS LADEN · COASTAL · OPEN LOAD"],
                  ["Origin",          "Pick-up / loading location"],
                  ["Destination",     "Drop-off / unloading location"],
                ] as [string, string][]
              ).map(([col, note]) => (
                <div key={col} className="grid grid-cols-[160px_1fr] items-start gap-4 border-b border-separator-border px-5 py-2.5 hover:bg-fill-2">
                  <span className="text-caption-1-semibold text-text-primary">{col}</span>
                  <span className="text-xs leading-relaxed text-text-secondary">{note}</span>
                </div>
              ))}

              {/* ── Section 2: From trip sheet ── */}
              <div className="flex items-center gap-2 border-b border-separator-border bg-purple-surface/60 px-5 py-2">
                <span className="h-2 w-2 rounded-full bg-purple-solid" />
                <p className="text-caption-2-semibold text-purple-text">Fetched from trip sheet</p>
              </div>
              {(
                [
                  ["Lift On/Off",    "Trip sheet → Lift On / Off Expense",              "Amount paid for container lift-on or lift-off at port / depot"],
                  ["Total Expenses", "Trip sheet → Driver Expenses (out-of-pocket)",     "Driver batta + all expenses the driver paid from his own pocket — port pass, mamol, tolls, parking, etc."],
                  ["Total Advance",  "Trip sheet → Driver Advance Amount",               "Initial advance + any additional advance paid before or during the trip"],
                  ["Hire Amount",    "Trip sheet → Hire Amount",                         "Agreed freight / transport hire for this trip"],
                ] as [string, string, string][]
              ).map(([col, src, note]) => (
                <div key={col} className="grid grid-cols-[160px_1fr] items-start gap-4 border-b border-separator-border px-5 py-2.5 hover:bg-fill-2">
                  <span className="text-caption-1-semibold text-text-primary">{col}</span>
                  <div className="flex flex-col gap-1">
                    <span className="inline-flex w-fit items-center rounded-md bg-purple-surface-strong px-2 py-0.5 font-mono text-caption-2-medium text-purple-text">{src}</span>
                    <span className="text-xs leading-relaxed text-text-secondary">{note}</span>
                  </div>
                </div>
              ))}

              {/* ── Section 3: Calculated ── */}
              <div className="flex items-center gap-2 border-b border-separator-border bg-success-surface/60 px-5 py-2">
                <span className="h-2 w-2 rounded-full bg-success-solid" />
                <p className="text-caption-2-semibold text-success-text">Calculated fields</p>
              </div>

              {/* Outstanding Advance */}
              <div className="grid grid-cols-[160px_1fr] items-start gap-4 border-b border-separator-border px-5 py-3 hover:bg-fill-2">
                <span className="text-caption-1-semibold text-text-primary">Outstanding Advance</span>
                <div className="flex flex-col gap-2">
                  <span className="inline-flex w-fit items-center rounded-md bg-warning-surface-strong px-2 py-0.5 font-mono text-caption-2-semibold text-warning-text">
                    Total Advance − Total Expenses
                  </span>
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-warning-surface-strong px-1.5 py-px text-caption-2-semibold text-warning-text">&gt; 0</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">Advance balance still in driver&apos;s hand — driver has company money left over</p>
                    </div>
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-danger-surface-strong px-1.5 py-px text-caption-2-semibold text-danger-text">&lt; 0</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">Driver spent own money — company owes the driver reimbursement</p>
                    </div>
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-fill-2 px-1.5 py-px text-caption-2-semibold text-text-tertiary">= 0</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">Fully settled — no balance either way</p>
                    </div>
                  </div>
                </div>
              </div>

              {/* Regular Pay */}
              <div className="grid grid-cols-[160px_1fr] items-start gap-4 border-b border-separator-border px-5 py-3 hover:bg-fill-2">
                <span className="text-caption-1-semibold text-text-primary">Regular Pay</span>
                <div className="flex flex-col gap-1.5">
                  <span className="inline-flex w-fit items-center rounded-md bg-accent-surface-strong px-2 py-0.5 font-mono text-caption-2-semibold text-accent-text">
                    Driver Batta Amount (from the trip)
                  </span>
                  <p className="text-[11px] leading-relaxed text-text-secondary">
                    Pulled directly from the <span className="font-semibold text-text-primary">Driver Batta Amount</span> field set when the trip
                    was assigned — not recalculated here. That field already applies whichever compensation type was chosen at assignment time:
                  </p>
                  <div className="flex flex-col gap-1">
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-success-surface-strong px-1.5 py-px text-caption-2-semibold text-success-text">Normal</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">
                        Truck&apos;s branch Driver Compensation % × Hire Amount, e.g. Tuticorin (12%) · Hire ₹10,000 → ₹1,200
                      </p>
                    </div>
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-accent-surface-strong px-1.5 py-px text-caption-2-semibold text-accent-text">Default</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">
                        Looked up from <span className="font-semibold text-text-primary">Admin → Default Batta Management</span> by the truck&apos;s
                        branch, trip category, and container type.
                      </p>
                    </div>
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-purple-surface-strong px-1.5 py-px text-caption-2-semibold text-purple-text">Custom</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">
                        A manually entered amount, typed in on the trip assignment form.
                      </p>
                    </div>
                  </div>
                  <p className="text-[11px] leading-relaxed text-text-secondary">
                    Falls back to the amount on the trip&apos;s Trip Sheet only if the trip itself has no Driver Batta Amount recorded.
                  </p>
                </div>
              </div>

              {/* Net Payable */}
              <div className="grid grid-cols-[160px_1fr] items-start gap-4 px-5 py-3 hover:bg-fill-2">
                <span className="text-caption-1-semibold text-text-primary">Net Payable</span>
                <div className="flex flex-col gap-2">
                  <span className="inline-flex w-fit items-center rounded-md bg-success-surface-strong px-2 py-0.5 font-mono text-caption-2-semibold text-success-text">
                    Regular Pay − Outstanding Advance
                  </span>
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-warning-surface-strong px-1.5 py-px text-caption-2-semibold text-warning-text">Outstanding &gt; 0</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">Deducts the leftover advance — company pays less since driver already holds cash</p>
                    </div>
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-danger-surface-strong px-1.5 py-px text-caption-2-semibold text-danger-text">Outstanding &lt; 0</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">Adds reimbursement — subtracting a negative increases the payout (company owes extra)</p>
                    </div>
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-fill-2 px-1.5 py-px text-caption-2-semibold text-text-tertiary">Outstanding = 0</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">No adjustment — Net Payable equals Regular Pay exactly</p>
                    </div>
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-purple-surface-strong px-1.5 py-px text-caption-2-semibold text-purple-text">RETURN TRIP</span>
                      <p className="text-[11px] leading-relaxed text-text-secondary">
                        Exception: by default its <span className="font-semibold text-text-primary">batta isn&apos;t paid</span> (marked with an asterisk *) —
                        a return load&apos;s batta is normally paid beforehand and rides along with the outbound trip&apos;s pay — but any advance left with the
                        driver is still deducted. If <span className="font-semibold text-text-primary">Is Batta Applicable</span> was set to Yes on
                        that trip (batta still owed), the batta is included too.
                      </p>
                    </div>
                  </div>
                </div>
              </div>

            </div>
          </div>
        </div>
      )}

      {loading ? (
        <div className="py-10 text-center text-sm text-text-secondary">Loading trip data…</div>
      ) : allRows.length === 0 ? (
        <EmptyState size="compact" illustration="logistics" title="No completed trips with sheets found for this driver" />
      ) : rows.length === 0 ? (
        <EmptyState size="compact" illustration="not-found" title="No trips match the selected date filter" />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="overflow-auto max-h-[calc(90vh-340px)] rounded-lg border border-separator-border">
            <table className="w-full text-left text-xs whitespace-nowrap border-collapse">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-separator-border bg-fill-1">
                  <th className={thClass}>Trip ID</th>
                  <th className={thClass}>Driver</th>
                  <th className={thClass}>Truck Reg</th>
                  <th className={thClass}>Branch</th>
                  <th className={thClass}>Container Spec</th>
                  <th className={thClass}>Container No</th>
                  <th className={thClass}>Booking Date</th>
                  <th className={thClass}>Trip Category</th>
                  <th className={thClass}>Cargo Type</th>
                  <th className={thClass}>Origin</th>
                  <th className={thClass}>Destination</th>
                  <th className={thRClass}>Lift On/Off</th>
                  <th className={thRClass}>Total Expenses</th>
                  <th className={thRClass}>Total Advance</th>
                  <th className={thRClass}>Outstanding</th>
                  <th className={thRClass}>Hire Amount</th>
                  <th className={thRClass}>Regular Pay</th>
                  <th className={thRClass}>Net Payable</th>
                </tr>
              </thead>
              <PagedTbody className="divide-y divide-separator-border" items={rows}>
                {(row, i) => {
                  const isReturnTrip = row.tripCategory === "RETURN TRIP";
                  return (
                  <tr key={`${row.tripId}-${i}`} className={`hover:bg-fill-2 ${row.excludedFromTotal ? "bg-purple-surface/40" : ""}`}>
                    <td className="px-3 py-2.5 font-medium text-purple-text">{row.tripId}</td>
                    <td className="px-3 py-2.5 text-text-primary">{row.driverName}</td>
                    <td className="px-3 py-2.5 font-mono text-text-primary">{row.truckReg}</td>
                    <td className="px-3 py-2.5 text-text-secondary">{row.truckBranch}</td>
                    <td className="px-3 py-2.5 text-text-secondary max-w-[140px] truncate">{row.containerSpec}</td>
                    <td className="px-3 py-2.5 font-mono text-text-primary">{row.containerNo}</td>
                    <td className="px-3 py-2.5 text-text-secondary">{fmtDate(row.bookingDate)}</td>
                    <td className="px-3 py-2.5 text-text-secondary">
                      {row.tripCategory}
                      {row.excludedFromTotal && (
                        <span
                          title="Return load — batta paid beforehand with the outbound trip's pay; only leftover advance is deducted"
                          className="ml-1.5 inline-block rounded-full bg-purple-surface-strong px-1.5 py-0.5 text-[9px] font-semibold text-purple-text"
                        >
                          Batta Excluded
                        </span>
                      )}
                      {isReturnTrip && !row.excludedFromTotal && (
                        <span
                          title="Batta marked applicable on this trip — still owed, included in Net Payable"
                          className="ml-1.5 inline-block rounded-full bg-success-surface-strong px-1.5 py-0.5 text-[9px] font-semibold text-success-text"
                        >
                          Batta Applicable
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-text-secondary">{cargoLabel(row.cargoClassification)}</td>
                    <td className="px-3 py-2.5 text-text-primary max-w-[130px] truncate">{row.origin}</td>
                    <td className="px-3 py-2.5 text-text-primary max-w-[130px] truncate">{row.destination}</td>
                    <td className="px-3 py-2.5 text-right text-text-secondary">
                      {row.hasSheet ? fmtCur(row.liftOnOff) : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right text-text-primary font-medium">
                      {row.hasSheet ? fmtCur(row.totalExpenses) : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right text-text-primary font-medium">
                      {row.hasSheet ? fmtCur(row.totalAdvance) : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {row.hasSheet ? <OutstandingCell v={row.outstandingAdvance} /> : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right text-text-primary">
                      {row.hasSheet ? fmtCur(row.hireAmount) : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right text-accent-text font-semibold">
                      {row.hasSheet ? (
                        <span title={`Driver Batta Amount from the trip (${row.driverCompensationType} compensation)`}>
                          {fmtCur(row.regularPay)}
                        </span>
                      ) : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {row.hasSheet ? (
                        <span className="inline-flex items-center gap-1.5">
                          <NetPayableCell v={row.netPayable} />
                          {row.excludedFromTotal && (
                            <span
                              title="Batta not paid on this return load — this is only the leftover advance being deducted"
                              className="text-text-tertiary"
                            >
                              *
                            </span>
                          )}
                        </span>
                      ) : <span className="text-text-tertiary">—</span>}
                    </td>
                  </tr>
                  );
                }}
              </PagedTbody>
            </table>
          </div>

          {/* Legend */}
          <div className="flex flex-wrap gap-4 text-[11px] text-text-secondary">
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-full bg-warning-solid" />
              Outstanding &gt; 0: advance balance still in driver&apos;s hand
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-full bg-danger-solid" />
              Outstanding &lt; 0: driver spent own money — company owes reimbursement
            </span>
            {rows.some((r) => r.excludedFromTotal) && (
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 rounded-full bg-purple-solid" />
                Net Payable marked * (RETURN LOAD, batta not applicable): batta not paid — only leftover advance is deducted
              </span>
            )}
          </div>

          {/* Net payable summary */}
          <div className="flex items-center justify-between rounded-lg border border-success-border bg-success-surface px-4 py-3">
            <span className="text-body-semibold text-text-primary">
              Total Net Payable
              {filterMode !== "all" && (
                <span className="ml-2 text-caption-1-regular text-text-secondary">
                  ({rows.length} trip{rows.length !== 1 ? "s" : ""})
                </span>
              )}
            </span>
            <span className="text-title-3-semibold text-success-text">{fmtCur(totalNetPayable)}</span>
          </div>

          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-border-button-default px-4 py-2 text-body-semibold text-text-primary hover:bg-fill-2"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
