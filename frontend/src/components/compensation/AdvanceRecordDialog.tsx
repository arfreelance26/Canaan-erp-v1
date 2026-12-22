"use client";
import { cargoLabel } from "@/lib/trip-data";

import { useEffect, useState, useMemo } from "react";
import { RiDownloadLine as Download, RiBookOpenLine as BookOpen } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { tripsApi } from "@/lib/api";
import type { Trip } from "@/types/trip";
import type { TripClosureData } from "@/types/trip-closure";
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
  driverAdvance: number;
  additionalDriverAdvance: number;
  totalAdvance: number;
  completedDate: string;
  hasClosure: boolean;
};

export function AdvanceRecordDialog({ open, onClose, driver, trips, trucks, onShowGuide, rangeFrom, rangeTo }: Props) {
  const [closures, setClosures] = useState<Map<string, TripClosureData>>(new Map());
  const [loading, setLoading] = useState(false);

  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");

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
    setClosures(new Map());
    // One bulk request for the driver's trips instead of one per trip.
    tripsApi.getClosuresBulk(driverTrips.map((t) => t.id))
      .then(setClosures)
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
        const c = closures.get(t.id);
        const truck = trucks.find((tr) => tr.truckId === t.vehicleId);

        const driverAdv = parseFloat(c?.driverAdvance ?? "0") || 0;
        const addlAdv = parseFloat(c?.additionalDriverAdvance ?? "0") || 0;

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
          driverAdvance: driverAdv,
          additionalDriverAdvance: addlAdv,
          totalAdvance: driverAdv + addlAdv,
          completedDate: c?.tripCompletedDate ?? "",
          hasClosure: !!c,
        };
      }),
    [driverTrips, closures, trucks, driver]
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

  const grandTotal = rows.reduce((sum, r) => sum + r.totalAdvance, 0);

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
    pdf.setFillColor(255, 247, 230);
    pdf.rect(0, 0, pageW, 28, "F");
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(16);
    pdf.setTextColor(120, 60, 10);
    pdf.text(`Advance Record — ${driver?.name ?? ""}`, marginX, 12);
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(9);
    pdf.setTextColor(100, 70, 20);
    pdf.text(`Date Range: ${filterLabel()}     Trips: ${rows.length}     (All amounts in Rs)`, marginX, 20);
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9);
    pdf.setTextColor(160, 80, 0);
    pdf.text(`Total Advance Paid (Rs): ${fmtNum(grandTotal)}`, pageW - marginX, 20, { align: "right" });
    y = 34;

    // All columns from the on-screen table (amounts flagged for Rs)
    type Col = { label: string; w: number; align: "left" | "right"; amt?: boolean };
    const cols: Col[] = [
      { label: "Trip ID",          w: 24, align: "left"  },
      { label: "Truck Reg",        w: 22, align: "left"  },
      { label: "Branch",           w: 18, align: "left"  },
      { label: "Container Spec",   w: 24, align: "left"  },
      { label: "Container No",     w: 24, align: "left"  },
      { label: "Booking Date",     w: 20, align: "left"  },
      { label: "Trip Category",    w: 22, align: "left"  },
      { label: "Cargo Type",       w: 20, align: "left"  },
      { label: "Origin",           w: 20, align: "left"  },
      { label: "Destination",      w: 20, align: "left"  },
      { label: "Driver Advance",   w: 22, align: "right", amt: true },
      { label: "Additional Advance", w: 24, align: "right", amt: true },
      { label: "Total Advance",    w: 22, align: "right", amt: true },
    ];
    const totalColW = cols.reduce((s, c) => s + c.w, 0);
    const scale = (pageW - marginX * 2) / totalColW;
    const scaledCols = cols.map((c) => ({
      ...c,
      w: c.w * scale,
      lines: pdf.splitTextToSize(c.amt ? `${c.label} (Rs)` : c.label, c.w * scale - 2) as string[],
    }));

    const hdrLines = Math.max(...scaledCols.map((c) => c.lines.length));
    const hdrH = hdrLines * 3 + 3;
    const rowH = 6;

    const drawHeader = () => {
      pdf.setFillColor(255, 225, 170);
      pdf.rect(marginX, y, pageW - marginX * 2, hdrH, "F");
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(6);
      pdf.setTextColor(120, 60, 10);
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
        pdf.setFillColor(255, 252, 244);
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
        row.hasClosure ? fmtNum(row.driverAdvance)           : "—",
        row.hasClosure ? fmtNum(row.additionalDriverAdvance) : "—",
        row.hasClosure ? fmtNum(row.totalAdvance)            : "—",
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
    pdf.setFillColor(255, 230, 180);
    pdf.rect(marginX, y, pageW - marginX * 2, 9, "F");
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9);
    pdf.setTextColor(160, 80, 0);
    pdf.text("Total Advance Paid (Rs)", marginX + 2, y + 6);
    pdf.text(fmtNum(grandTotal), pageW - marginX - 2, y + 6, { align: "right" });

    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-");
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(7);
    pdf.setTextColor(160);
    pdf.text(`Generated on ${today} | Canaan Global`, marginX, pageH - 5);
    pdf.save(`Advance_Record_${(driver?.name ?? "Driver").replace(/\s+/g, "_")}_${filterMode}.pdf`);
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
      "Driver Advance (Rs)": row.hasClosure ? row.driverAdvance : "—",
      "Additional Advance (Rs)": row.hasClosure ? row.additionalDriverAdvance : "—",
      "Total Advance (Rs)": row.hasClosure ? row.totalAdvance : "—",
    }));
    data.push({ "Trip ID": "Total Advance Paid (Rs)", "Total Advance (Rs)": grandTotal } as (typeof data)[number]);
    const ws = utils.json_to_sheet(data);
    const wb = utils.book_new();
    utils.book_append_sheet(wb, ws, "Advance Record");
    writeFile(wb, `Advance_Record_${(driver?.name ?? "Driver").replace(/\s+/g, "_")}_${filterMode}.xlsx`);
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

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Advance Record — ${driver?.name ?? ""}`}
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
      {/* Filters */}
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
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
        </div>
      </div>

      {loading ? (
        <div className="py-10 text-center text-sm text-text-secondary">Loading advance data…</div>
      ) : allRows.length === 0 ? (
        <EmptyState size="compact" illustration="logistics" title="No completed trips found for this driver" />
      ) : rows.length === 0 ? (
        <EmptyState size="compact" illustration="not-found" title="No trips match the selected date filter" />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="overflow-auto max-h-[calc(90vh-280px)] rounded-lg border border-separator-border">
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
                  <th className={thRClass}>Driver Advance</th>
                  <th className={thRClass}>Additional Advance</th>
                  <th className={thRClass}>Total Advance</th>
                </tr>
              </thead>
              <PagedTbody className="divide-y divide-separator-border" items={rows}>
                {(row, i) => (
                  <tr key={`${row.tripId}-${i}`} className="hover:bg-fill-2">
                    <td className="px-3 py-2.5 font-medium text-purple-text">{row.tripId}</td>
                    <td className="px-3 py-2.5 text-text-primary">{row.driverName}</td>
                    <td className="px-3 py-2.5 font-mono text-text-primary">{row.truckReg}</td>
                    <td className="px-3 py-2.5 text-text-secondary">{row.truckBranch}</td>
                    <td className="px-3 py-2.5 text-text-secondary max-w-[140px] truncate">{row.containerSpec}</td>
                    <td className="px-3 py-2.5 font-mono text-text-primary">{row.containerNo}</td>
                    <td className="px-3 py-2.5 text-text-secondary">{fmtDate(row.bookingDate)}</td>
                    <td className="px-3 py-2.5 text-text-secondary">{row.tripCategory}</td>
                    <td className="px-3 py-2.5 text-text-secondary">{cargoLabel(row.cargoClassification)}</td>
                    <td className="px-3 py-2.5 text-text-primary max-w-[130px] truncate">{row.origin}</td>
                    <td className="px-3 py-2.5 text-text-primary max-w-[130px] truncate">{row.destination}</td>
                    <td className="px-3 py-2.5 text-right text-text-primary">
                      {row.hasClosure ? fmtCur(row.driverAdvance) : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right text-text-primary">
                      {row.hasClosure ? fmtCur(row.additionalDriverAdvance) : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right font-semibold text-orange-text">
                      {row.hasClosure ? fmtCur(row.totalAdvance) : <span className="text-text-tertiary">—</span>}
                    </td>
                  </tr>
                )}
              </PagedTbody>
            </table>
          </div>

          <div className="flex items-center justify-between rounded-lg border border-orange-border bg-orange-surface px-4 py-3">
            <span className="text-body-semibold text-text-primary">
              Total Advance Paid
              {filterMode !== "all" && (
                <span className="ml-2 text-caption-1-regular text-text-secondary">
                  ({rows.length} trip{rows.length !== 1 ? "s" : ""})
                </span>
              )}
            </span>
            <span className="text-title-3-semibold text-orange-text">{fmtCur(grandTotal)}</span>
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
