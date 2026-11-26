"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { RiEyeLine as Eye, RiFileExcel2Line as FileSpreadsheet, RiFileTextLine as FileText, RiLoader4Line as Loader2, RiCloseLine as X } from "@remixicon/react";
import { saveBlob } from "@/lib/api";
import { showError } from "@/lib/feedback";
import { SheetPreview, readSheet, hasWideTable, type SheetView } from "@/components/ui/SheetPreview";
import { Segmented } from "@/components/ui/Segmented";

// The preview's layout choice (Auto / Table / Cards), remembered on this browser.
const VIEW_KEY = "report-preview-view";

import { EmptyState } from "@/components/ui/EmptyState";
import { trackExport } from "@/hooks/useActivityTracking";
export type PreviewSheet = { name: string; rows: string[][] };

type Props = {
  title: string;
  filename: string;
  blob: Blob;
  sheets: PreviewSheet[];
  onClose: () => void;
  /** A page's own PDF report (e.g. Profitability), instead of printing the sheet on screen. */
  onPdf?: (option: boolean) => Promise<void>;
  /** What the page's PDF is, under the buttons. */
  pdfNote?: string;
  /** A tick box for the page's PDF (e.g. "Include each journey part by part"). */
  pdfOption?: { label: string; defaultOn: boolean };
};

const PREVIEW_ROW_LIMIT = 200;
const PDF_ROW_LIMIT = 3000;

// Read-only preview of an export (same data the Excel file contains) with the
// choice to download it as Excel (the original file) or PDF (rendered here).
export function ExportPreviewDialog({ title, filename, blob, sheets, onClose, onPdf, pdfNote, pdfOption }: Props) {
  const [active, setActive] = useState(0);
  const [optionOn, setOptionOn] = useState(pdfOption?.defaultOn ?? false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const sheet = sheets[active] ?? { name: "", rows: [] };
  const [header, ...body] = sheet.rows;
  // The preview never scrolls sideways: SheetPreview fits each table to the
  // window, or shows a very wide one as cards (every value labelled).
  const shownRows = useMemo(() => sheet.rows.slice(0, PREVIEW_ROW_LIMIT + 1), [sheet.rows]);
  const wide = useMemo(() => hasWideTable(readSheet(shownRows)), [shownRows]);
  const [view, setView] = useState<SheetView>("auto");
  useEffect(() => {
    try {
      const saved = localStorage.getItem(VIEW_KEY) as SheetView | null;
      if (saved === "auto" || saved === "table" || saved === "cards") setView(saved);
    } catch { /* storage blocked: Auto */ }
  }, []);
  function pickView(v: SheetView) {
    setView(v);
    try { localStorage.setItem(VIEW_KEY, v); } catch { /* not remembered */ }
  }

  async function handlePdf() {
    if (pdfBusy) return;
    if (onPdf) {
      setPdfBusy(true);
      try {
        await onPdf(optionOn);
      } catch {
        showError("Failed to generate PDF.");
      } finally {
        setPdfBusy(false);
      }
      return;
    }
    if (!header) return;
    setPdfBusy(true);
    try {
      const { default: jsPDF } = await import("jspdf");
      const cols = header.length;
      const pdf = new jsPDF({ orientation: "landscape", unit: "mm", format: cols > 14 ? "a3" : "a4" });
      const pageW = pdf.internal.pageSize.getWidth();
      const pageH = pdf.internal.pageSize.getHeight();
      const margin = 10;
      const rowH = 6;
      const colW = (pageW - margin * 2) / cols;
      const fontSize = Math.max(4.5, Math.min(8, 9 - cols * 0.25));
      const fit = (text: string) => {
        const lines = pdf.splitTextToSize(text, colW - 2) as string[];
        return lines.length > 1 || (lines[0] ?? "") !== text ? `${(lines[0] ?? "").slice(0, -1)}…` : text;
      };

      const drawHeader = (y: number) => {
        pdf.setFillColor(27, 43, 94);
        pdf.rect(margin, y, pageW - margin * 2, rowH + 1, "F");
        pdf.setFont("helvetica", "bold");
        pdf.setFontSize(fontSize);
        pdf.setTextColor(255, 255, 255);
        header.forEach((h, i) => pdf.text(fit(h.toUpperCase()), margin + i * colW + 1, y + 4.5));
        return y + rowH + 1;
      };

      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(13);
      pdf.setTextColor(27, 43, 94);
      pdf.text(title, margin, 12);
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8);
      pdf.setTextColor(100, 100, 100);
      const rowsForPdf = body.slice(0, PDF_ROW_LIMIT);
      pdf.text(
        `${sheet.name} · ${body.length} row${body.length === 1 ? "" : "s"}${body.length > PDF_ROW_LIMIT ? ` (first ${PDF_ROW_LIMIT} shown)` : ""}`,
        margin,
        17,
      );

      let y = drawHeader(21);
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(fontSize);
      rowsForPdf.forEach((row, r) => {
        if (y + rowH > pageH - margin) {
          pdf.addPage();
          y = drawHeader(margin);
          pdf.setFont("helvetica", "normal");
          pdf.setFontSize(fontSize);
        }
        if (r % 2 === 1) {
          pdf.setFillColor(245, 247, 250);
          pdf.rect(margin, y, pageW - margin * 2, rowH, "F");
        }
        pdf.setTextColor(30, 30, 30);
        row.forEach((cell, i) => pdf.text(fit(cell ?? ""), margin + i * colW + 1, y + 4.2));
        y += rowH;
      });

      trackExport(`${filename.replace(/\.xlsx$/i, "")}.pdf`);
      pdf.save(`${filename.replace(/\.xlsx$/i, "")}.pdf`);
    } catch {
      showError("Failed to generate PDF.");
    } finally {
      setPdfBusy(false);
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-scrim/50 p-4"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="flex max-h-[90vh] w-full max-w-6xl animate-modal-in flex-col overflow-hidden rounded-2xl bg-background-primary-default shadow-2xl">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-separator-border px-6 py-4">
          <div className="flex min-w-0 items-center gap-3.5">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
              <Eye className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <h2 className="truncate text-title-3-semibold tracking-tight text-text-primary">{title}</h2>
              <p className="mt-0.5 text-xs text-text-secondary">
                {body.length.toLocaleString("en-IN")} row{body.length === 1 ? "" : "s"}
                {header ? ` · ${header.length} column${header.length === 1 ? "" : "s"}` : ""}
                {body.length > PREVIEW_ROW_LIMIT && ` · showing the first ${PREVIEW_ROW_LIMIT}`}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="shrink-0 rounded-lg p-1 text-text-tertiary transition-colors hover:text-text-secondary">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Sheet tabs */}
        {sheets.length > 1 && (
          <div className="flex shrink-0 flex-wrap gap-2 border-b px-5 py-2.5">
            {sheets.map((s, i) => (
              <button
                key={s.name + i}
                type="button"
                onClick={() => setActive(i)}
                className={`rounded-full px-3 py-1 text-caption-1-semibold transition-colors ${
                  i === active ? "bg-accent-solid text-on-solid" : "border border-separator-border bg-background-primary-default text-text-secondary hover:bg-fill-2"
                }`}
              >
                {s.name}
              </button>
            ))}
          </div>
        )}

        {/* Table */}
        <div className="flex min-h-0 flex-1 flex-col bg-fill-1 p-4">
          {!header || body.length === 0 ? (
            <EmptyState size="compact" illustration="no-data" title="Nothing to export" description="No data matches the current selection" className="rounded-2xl border border-separator-border bg-background-primary-default" />
          ) : (
            <>
              {/* Layout: Auto fits tables to the window and turns very wide ones into cards. */}
              <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-text-tertiary">
                  {wide && view !== "table" ? "Wide tables are shown as cards, so nothing scrolls sideways." : "Tables fit the window: no sideways scrolling."}
                </p>
                <Segmented<SheetView>
                  value={view}
                  onChange={pickView}
                  label="Preview layout"
                  options={[{ value: "auto", label: "Auto" }, { value: "table", label: "Table" }, { value: "cards", label: "Cards" }]}
                />
              </div>
              {/* Scrolls down only: overflow-x is clipped, every table fits the width. */}
              <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto overflow-x-hidden rounded-xl border border-separator-border bg-background-primary-default p-3">
                <SheetPreview rows={shownRows} view={view} />
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-separator-border px-6 py-3.5">
          <p className="text-xs text-text-tertiary">
            Downloads include every row{sheets.length > 1 ? " and sheet" : ""}{onPdf ? ` · the PDF is ${pdfNote ?? "the full report (summary, trucks and trips)"}` : ""}.
          </p>
          <div className="flex flex-wrap items-center gap-2">
          {onPdf && pdfOption && (
            <label className="mr-1 flex cursor-pointer items-center gap-2 text-caption-1-medium text-text-secondary">
              <input type="checkbox" checked={optionOn} disabled={pdfBusy} onChange={(e) => setOptionOn(e.target.checked)}
                className="h-4 w-4 rounded border-separator-border-strong accent-accent-solid" />
              {pdfOption.label}
            </label>
          )}
          <button
            type="button"
            onClick={() => saveBlob(blob, filename)}
            className="flex items-center gap-2 rounded-full border border-success-border bg-success-surface px-4 py-2 text-body-semibold text-success-text transition duration-200 hover:bg-success-surface-strong hover:shadow-sm"
          >
            <FileSpreadsheet className="h-4 w-4" />
            Download Excel
          </button>
          <button
            type="button"
            onClick={handlePdf}
            disabled={pdfBusy || (!onPdf && (!header || body.length === 0))}
            className="flex items-center gap-2 rounded-full border border-danger-border bg-danger-surface px-4 py-2 text-body-semibold text-danger-text transition duration-200 hover:bg-danger-surface-strong hover:shadow-sm disabled:cursor-not-allowed disabled:opacity-50"
          >
            {pdfBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
            {pdfBusy ? "Generating..." : "Download PDF"}
          </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
