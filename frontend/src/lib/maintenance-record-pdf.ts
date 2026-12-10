/**
 * Maintenance Hub → View Maintenance Record → "Download PDF" (2026-12-09): the
 * record as an A4 paper copy, laid out like the on-screen sheet
 * (components/maintenance/MaintenanceRecordSheet.tsx): company letterhead with
 * logo and motto, truck and job, work done with quote vs actual, daily work
 * log, closing remark, proof of payment and the sign-off row.
 */
import type { MaintenanceJob, MaintenanceJobLog, MaintenanceJobProof } from "@/lib/api";
import { clean, createReportPdf, dmy, GREEN, GREY, INK, NAVY, RED, AMBER, type Column, type RGB } from "./report-pdf-kit";

const GOLD: RGB = [176, 136, 40];
const LINE: RGB = [214, 219, 228];
const SOFT: RGB = [244, 246, 250];

const rs = (v: number | null | undefined) =>
  v == null ? "-" : `Rs. ${v.toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const km = (v: number) => `${v.toLocaleString("en-IN")} km`;
const when = (iso: string | null | undefined) => {
  if (!iso) return "";
  const d = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric", hour: "numeric", minute: "2-digit",
  }).replace(/\//g, "-");
};

const STATUS: Record<string, { label: string; color: RGB }> = {
  none: { label: "NOT SENT FOR APPROVAL", color: GREY },
  Pending: { label: "WAITING FOR APPROVAL", color: AMBER },
  Approved: { label: "APPROVED", color: GREEN },
  Rejected: { label: "REJECTED", color: RED },
};

type Line = MaintenanceJob["lines"][number];

export async function downloadMaintenanceRecordPdf(job: MaintenanceJob, logs: MaintenanceJobLog[], proofs: MaintenanceJobProof[]) {
  const { companyLogo } = await import("./doc-capture");
  const kit = await createReportPdf({ reportName: "Maintenance Record", period: job.code, orientation: "portrait" });
  const { pdf, W, M, text, para, fit, ensure, table, finish } = kit;
  const CW = W - M * 2;
  const TITLE = `Maintenance Record ${job.code}`;

  // ── Letterhead: logo, company name, motto, status stamp ──
  try {
    const logo = await companyLogo();
    pdf.addImage(logo, "PNG", M, 7, 30, 16.7);
  } catch { /* the name still carries it */ }
  pdf.setDrawColor(...GOLD);
  pdf.setLineWidth(0.3);
  pdf.line(M + 34, 9, M + 34, 22);
  text("CANAAN GLOBAL INTERNATIONAL", M + 38, 14.5, { size: 12.5, bold: true, color: NAVY });
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(7);
  pdf.setTextColor(...GOLD);
  pdf.text("COMMIT  \u2022  ENDURE  \u2022  ACHIEVE  \u2022  SATISFY", M + 38, 20, { charSpace: 0.9 });

  const st = STATUS[job.request_status ?? "none"] ?? STATUS.none;
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(7.5);
  const sw = pdf.getTextWidth(st.label) + 8;
  pdf.setDrawColor(...st.color);
  pdf.setLineWidth(0.5);
  pdf.setLineDashPattern([1.2, 0.8], 0);
  pdf.roundedRect(W - M - sw, 9.5, sw, 8, 1.2, 1.2, "S");
  pdf.setLineDashPattern([], 0);
  text(st.label, W - M - sw / 2, 14.6, { size: 7.5, bold: true, color: st.color, align: "center" });

  // Navy + gold double rule
  pdf.setFillColor(...NAVY);
  pdf.rect(M, 27, CW, 0.9, "F");
  pdf.setFillColor(...GOLD);
  pdf.rect(M, 28.5, CW, 0.3, "F");

  // Title row
  text("MAINTENANCE HUB", M, 35, { size: 6.5, bold: true, color: GREY });
  text("Maintenance Record", M, 42, { size: 16, bold: true, color: INK });
  text("RECORD ID", W - M, 35, { size: 6.5, bold: true, color: GREY, align: "right" });
  text(job.code, W - M, 41.5, { size: 13, bold: true, color: INK, align: "right" });
  text(`Recorded on ${dmy(job.record_date)}`, W - M, 46, { size: 7, color: GREY, align: "right" });
  let y = 52;

  const section = (n: number, label: string) => {
    y = ensure(y, 14, TITLE);
    pdf.setFillColor(...SOFT);
    pdf.setDrawColor(...LINE);
    pdf.setLineWidth(0.2);
    pdf.rect(M, y, CW, 6.5, "FD");
    pdf.setFillColor(255, 255, 255);
    pdf.circle(M + 4, y + 3.25, 2, "FD");
    text(String(n), M + 4, y + 4.3, { size: 6.5, bold: true, align: "center" });
    text(label.toUpperCase(), M + 8, y + 4.4, { size: 7.5, bold: true, color: [80, 86, 100] });
    y += 6.5;
  };

  /** A grid of labelled boxes, like a printed form. */
  const boxes = (cells: [string, string, string?][], perRow: number) => {
    const w = CW / perRow;
    const h = 12;
    for (let i = 0; i < cells.length; i += perRow) {
      y = ensure(y, h, TITLE);
      cells.slice(i, i + perRow).forEach(([label, value, note], j) => {
        const x = M + j * w;
        pdf.setDrawColor(...LINE);
        pdf.setLineWidth(0.2);
        pdf.rect(x, y, w, h, "S");
        text(label.toUpperCase(), x + 2.5, y + 4, { size: 5.8, bold: true, color: GREY });
        text(fit(value, w - 5), x + 2.5, y + 8.2, { size: 8, bold: true });
        if (note) text(fit(note, w - 5), x + 2.5, y + 11, { size: 5.8, color: GREY });
      });
      y += h;
    }
  };

  /** A full-width labelled box holding a wrapped paragraph. */
  const textBox = (label: string, body: string) => {
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(8);
    const lines = pdf.splitTextToSize(clean(body || "-"), CW / 2 - 5) as string[];
    return { label, lines, h: 7 + lines.length * 3.4 };
  };

  // ── 1. Truck and job ──
  section(1, "Truck and job");
  const days = job.start_date && job.end_date
    ? Math.max(1, Math.round((Date.parse(job.end_date) - Date.parse(job.start_date)) / 86_400_000) + 1) : null;
  const ran = job.end_odometer !== null ? job.end_odometer - job.odometer : null;
  boxes([
    ["Truck", job.registration_number ?? "-", job.truck_code ?? ""],
    ["Maintenance Type", job.maintenance_type],
    ["Started", job.start_date ? dmy(job.start_date) : "-"],
    ["Ended", job.end_date ? dmy(job.end_date) : "-", days !== null ? `${days} day${days === 1 ? "" : "s"} in the workshop` : ""],
    ["Odometer in", km(job.odometer)],
    ["Odometer out", job.end_odometer !== null ? km(job.end_odometer) : "-", ran !== null && ran > 0 ? `${km(ran)} during the work` : ""],
    ["Next service at", job.remind_at_odometer ? km(job.remind_at_odometer) : "No reminder"],
    ["Daily notes", `${job.note_count} written`],
  ], 4);
  {
    const a = textBox("Compliant", job.compliant);
    const b = textBox("Remarks", job.remarks);
    const h = Math.max(a.h, b.h);
    y = ensure(y, h, TITLE);
    [a, b].forEach((t, j) => {
      const x = M + j * (CW / 2);
      pdf.setDrawColor(...LINE);
      pdf.rect(x, y, CW / 2, h, "S");
      text(t.label.toUpperCase(), x + 2.5, y + 4, { size: 5.8, bold: true, color: GREY });
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8);
      pdf.setTextColor(...INK);
      pdf.text(t.lines, x + 2.5, y + 8);
    });
    y += h + 5;
  }

  // ── 2. Work done ──
  section(2, "Work done");
  const done = job.lines.filter((l) => !l.not_done);
  const diffOf = (l: Line) => (!l.not_done && l.quoted_cost !== null && l.actual_cost !== null ? l.actual_cost - l.quoted_cost : null);
  const cols: Column<Line & { i: number }>[] = [
    { header: "#", width: 4, cell: (l) => ({ text: String(l.i + 1), color: GREY }) },
    { header: "Repair", width: 36, cell: (l) => ({
      text: `${l.repair_type}${l.maintenance_type !== job.maintenance_type ? ` (${l.maintenance_type})` : ""}${l.added_at_bill ? " [Added with the bill]" : l.added_at_close ? " [Added]" : ""}${l.not_done ? " [Not done]" : ""}`,
      bold: !l.not_done, color: l.not_done ? GREY : INK }) },
    { header: "Done by | where", width: 33, cell: (l) => ({
      text: [l.maintenance_by, l.maintenance_location].filter(Boolean).join(" | ") || "-" }) },
    { header: "Invoice", width: 19, cell: (l) => [l.invoice_number, l.invoice_date ? dmy(l.invoice_date) : "",
      l.bill_received_date ? `Recd ${dmy(l.bill_received_date)}` : ""].filter(Boolean).join(" | ") || "-" },
    { header: "Quoted", width: 12, align: "right", cell: (l) => rs(l.quoted_cost) },
    { header: "Actual", width: 12, align: "right", cell: (l) => ({ text: l.not_done ? "-" : l.actual_cost === null && job.bill_pending ? "Bill awaited" : rs(l.actual_cost), bold: true }) },
    { header: "Difference", width: 17, align: "right", cell: (l) => {
      const d = diffOf(l);
      if (d === null) return "";
      const pct = l.quoted_cost ? (d / l.quoted_cost) * 100 : null;
      return { text: d === 0 ? "Same" : `${d > 0 ? "+" : "-"}${rs(Math.abs(d))}${pct !== null ? ` (${d > 0 ? "+" : "-"}${Math.abs(pct).toFixed(0)}%)` : ""}`,
        color: d <= 0 ? GREEN : pct !== null && pct > 10 ? RED : AMBER, bold: true };
    } },
  ];
  const quotedDone = done.filter((l) => l.quoted_cost !== null);
  const quoted = quotedDone.reduce((s, l) => s + (l.quoted_cost ?? 0), 0);
  const actual = job.actual_total ?? done.reduce((s, l) => s + (l.actual_cost ?? 0), 0);
  const totalDiff = quotedDone.reduce((s, l) => s + (l.actual_cost ?? 0), 0) - quoted;
  y = table(job.lines.map((l, i) => ({ ...l, i })), cols, [
    { text: "" }, { text: `Total | ${done.length} repair${done.length === 1 ? "" : "s"} done` }, { text: "" }, { text: "" },
    { text: quotedDone.length ? rs(quoted) : "-", align: "right" }, { text: job.bill_pending ? "-" : rs(actual), align: "right" },
    { text: quotedDone.length && !job.bill_pending ? (totalDiff === 0 ? "Same" : `${totalDiff > 0 ? "+" : "-"}${rs(Math.abs(totalDiff))}`) : "", align: "right",
      color: totalDiff <= 0 ? GREEN : AMBER },
  ], y, TITLE);
  const reasons = job.lines.filter((l) => l.over_reason);
  if (reasons.length) {
    y += 3;
    for (const l of reasons) {
      y = ensure(y, 6, TITLE);
      y = para(`Why ${l.repair_type} cost more than its quote: ${l.over_reason}`, M, y + 1, CW, 7, GREY);
    }
  }
  y += 5;

  // ── 3. Daily work log ──
  section(3, "Daily work log");
  if (logs.length === 0) {
    y = para("No notes written.", M + 2.5, y + 4.5, CW, 8, GREY) + 2;
  } else {
    for (const l of [...logs].sort((a, b) => a.log_date.localeCompare(b.log_date))) {
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8);
      const lines = pdf.splitTextToSize(clean(l.note), CW - 32) as string[];
      const h = lines.length * 3.4 + 6;
      y = ensure(y, h, TITLE);
      text(dmy(l.log_date), M + 2.5, y + 4.5, { size: 8, bold: true });
      if (l.late) text("written late", M + 2.5, y + 8, { size: 6, color: AMBER });
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8);
      pdf.setTextColor(...INK);
      pdf.text(lines, M + 28, y + 4.5);
      text(l.written_by ?? "", M + 28, y + 4.5 + lines.length * 3.4, { size: 6, color: GREY });
      pdf.setDrawColor(...LINE);
      pdf.line(M, y + h, W - M, y + h);
      y += h;
    }
  }
  y += 5;

  // ── 4. Closing remark ──
  section(4, "Closing remark");
  y = para(job.closing_remark || "None", M + 2.5, y + 4.5, CW - 5, 8, job.closing_remark ? INK : GREY) + 4;

  // ── 5. Proof of payment ──
  section(5, "Proof of payment");
  y = para(proofs.length ? proofs.map((p) => `${p.file_name} (${p.kind === "pdf" ? "PDF" : "image"})`).join(",  ") : "No files attached.",
    M + 2.5, y + 4.5, CW - 5, 8, proofs.length ? INK : GREY) + 6;

  // ── Sign-off ──
  y = ensure(y, 24, TITLE);
  pdf.setFillColor(...NAVY);
  pdf.rect(M, y, CW, 0.9, "F");
  pdf.setFillColor(...GOLD);
  pdf.rect(M, y + 1.4, CW, 0.3, "F");
  y += 4;
  const signs: [string, string | null, string | null][] = [
    ["Created by", job.created_by, job.created_at],
    ["Started by", job.started_by, job.started_at],
    ["Closed by", job.closed_by, job.closed_at],
    ["Sent for approval by", job.sent_by, job.sent_at],
  ];
  const sw4 = CW / 4;
  signs.forEach(([label, who, at], i) => {
    const x = M + i * sw4;
    text(label.toUpperCase(), x + 2, y + 4, { size: 5.8, bold: true, color: GREY });
    text(fit(who ?? "", sw4 - 6), x + 2, y + 11, { size: 8.5, bold: true });
    pdf.setDrawColor(150, 150, 150);
    pdf.setLineDashPattern([0.8, 0.8], 0);
    pdf.line(x + 2, y + 12.5, x + sw4 - 4, y + 12.5);
    pdf.setLineDashPattern([], 0);
    text(when(at), x + 2, y + 16, { size: 6, color: GREY });
  });

  finish(`${job.code} Maintenance Record.pdf`);
}
