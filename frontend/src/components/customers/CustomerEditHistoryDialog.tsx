"use client";

import { useEffect, useMemo, useState } from "react";
import {
  RiAddLine as Plus, RiPencilLine as Pencil, RiDeleteBinLine as Trash2, RiArrowGoBackLine as Undo2,
  RiEyeLine as Eye,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { PillSearch } from "@/components/ui/PillSearch";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { EmptyState } from "@/components/ui/EmptyState";
import { PagedTbody } from "@/components/ui/PagedTbody";
import { customersApi, type CustomerEditEventRow } from "@/lib/api";
import { formatDateTime } from "@/lib/format-date";
import { showError } from "@/lib/feedback";
import { ExportPreviewDialog, type PreviewSheet } from "@/components/ui/ExportPreviewDialog";
import { cn } from "@/lib/utils";

/**
 * Our Customers → Edit History: every change ever logged, across every customer —
 * the customer's details, Customer Pricing, Final Customer Pricing, routes and
 * origins — with what changed (before → after). Filter by area and dates, search
 * by customer, person, route or trip, and download it as Excel. Fetched fresh
 * each time it's opened.
 */

type Area = "all" | "Customer" | "Customer Pricing" | "Final Pricing" | "Routes" | "Origins";
const AREAS: Area[] = ["all", "Customer", "Customer Pricing", "Final Pricing", "Routes", "Origins"];

function areaOf(event: string): Exclude<Area, "all"> {
  if (event.startsWith("Final Pricing")) return "Final Pricing";
  if (event.startsWith("Pricing")) return "Customer Pricing";
  if (event.startsWith("Route")) return "Routes";
  if (event.startsWith("Origin")) return "Origins";
  return "Customer";
}

/** "Pricing Edited" → the verb's icon and colour. */
function look(event: string): { Icon: typeof Plus; tone: string } {
  if (/Deleted$/.test(event)) return { Icon: Trash2, tone: "bg-danger-surface-strong text-danger-text" };
  if (/Edited$/.test(event)) return { Icon: Pencil, tone: "bg-warning-surface-strong text-warning-text" };
  if (/Restored$/.test(event)) return { Icon: Undo2, tone: "bg-success-surface-strong text-success-text" };
  return { Icon: Plus, tone: "bg-accent-surface-strong text-accent-text" };
}

/** The India date (YYYY-MM-DD) of a server time (UTC, maybe without "Z"). */
function dayOf(value: string): string {
  const v = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value) ? `${value}Z` : value;
  const d = new Date(v);
  if (isNaN(d.getTime())) return value.slice(0, 10);
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

export function CustomerEditHistoryDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [events, setEvents] = useState<CustomerEditEventRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [area, setArea] = useState<Area>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  // View: the filtered history as a report (Download Excel / PDF inside).
  const [preview, setPreview] = useState<{ blob: Blob; filename: string; sheets: PreviewSheet[] } | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true);
    customersApi.listEditEvents()
      .then((rows) => { if (live) setEvents(rows); })
      .catch(() => { if (live) showError("Couldn't load the Edit History."); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [open]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: events.length };
    for (const e of events) c[areaOf(e.event)] = (c[areaOf(e.event)] ?? 0) + 1;
    return c;
  }, [events]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return events.filter((e) => {
      if (area !== "all" && areaOf(e.event) !== area) return false;
      if (from || to) {
        const d = dayOf(e.createdAt);
        if (from && d < from) return false;
        if (to && d > to) return false;
      }
      if (!q) return true;
      return [e.customerName, e.actorName, e.actorRole ?? "", e.event, e.details ?? ""]
        .some((v) => v.toLowerCase().includes(q));
    });
  }, [events, search, area, from, to]);

  async function openView() {
    if (filtered.length === 0) return;
    const { utils, write } = await import("xlsx");
    const rows = filtered.map((e) => ({
      "When": formatDateTime(e.createdAt),
      "Customer": e.customerName,
      "Area": areaOf(e.event),
      "Action": e.event,
      "What changed": e.details ?? "",
      "By": e.actorName,
      "Role": e.actorRole ?? "",
    }));
    const ws = utils.json_to_sheet(rows);
    ws["!cols"] = [{ wch: 20 }, { wch: 30 }, { wch: 16 }, { wch: 26 }, { wch: 70 }, { wch: 22 }, { wch: 22 }];
    const wb = utils.book_new();
    utils.book_append_sheet(wb, ws, "Edit History");
    const file = `Our_Customers_Edit_History${area !== "all" ? `_${area.replace(/\s+/g, "_")}` : ""}.xlsx`;
    const blob = new Blob([write(wb, { type: "array", bookType: "xlsx" })],
      { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    const header = Object.keys(rows[0]);
    setPreview({ blob, filename: file, sheets: [{ name: "Edit History", rows: [header, ...rows.map((r) => header.map((h) => String(r[h as keyof typeof r] ?? "")))] }] });
  }

  const viewTitle = `Our Customers — Edit History${area !== "all" ? ` — ${area}` : ""}${from || to ? ` — ${from || "…"} to ${to || "…"}` : ""}`;

  return (
    <Dialog open={open} onClose={onClose} title="Edit History" className="sm:max-w-5xl">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <PillSearch placeholder="Search by customer, person, route or trip…" value={search} onChange={setSearch} />
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {(from || to) && (
              <button type="button" onClick={() => { setFrom(""); setTo(""); }}
                className="text-caption-1-medium text-text-tertiary hover:text-text-primary">
                Clear dates
              </button>
            )}
            <DateRangePill from={from} to={to} onFromChange={setFrom} onToChange={setTo} />
            <button
              type="button"
              onClick={openView}
              disabled={filtered.length === 0}
              className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Eye className="h-4 w-4" /> View
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {AREAS.map((a) => (
            <button
              key={a}
              type="button"
              onClick={() => setArea(a)}
              className={cn(
                "rounded-full border px-3 py-1 text-caption-1-semibold transition-colors",
                area === a
                  ? "border-accent-border bg-accent-surface-strong text-accent-text"
                  : "border-separator-border bg-background-primary-default text-text-secondary hover:bg-fill-1",
              )}
            >
              {a === "all" ? "All" : a}
              <span className="ml-1 tabular-nums opacity-70">{counts[a] ?? 0}</span>
            </button>
          ))}
        </div>

        {loading ? (
          <p className="py-8 text-center text-sm text-text-tertiary">Loading history…</p>
        ) : filtered.length === 0 ? (
          <EmptyState
            size="compact"
            illustration={events.length === 0 ? "no-data" : "not-found"}
            title={events.length === 0 ? "No customer changes have been logged yet" : "No history matches these filters"}
          />
        ) : (
          <>
            <p className="text-caption-1-medium text-text-tertiary">
              {filtered.length} change{filtered.length === 1 ? "" : "s"}
            </p>
            <div className="max-h-[60vh] overflow-auto rounded-lg border border-separator-border">
              <table className="w-full min-w-[820px] text-left text-sm">
                <thead className="sticky top-0 z-10 bg-fill-1">
                  <tr className="border-b border-separator-border">
                    <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">When</th>
                    <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Customer</th>
                    <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Action</th>
                    <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">What changed</th>
                    <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">By</th>
                  </tr>
                </thead>
                <PagedTbody className="divide-y divide-separator-border" items={filtered}>
                  {(e) => {
                    const { Icon, tone } = look(e.event);
                    const parts = e.details ? e.details.split(" · ") : [];
                    return (
                      <tr key={e.id} className="align-top">
                        <td className="whitespace-nowrap px-3 py-2.5 text-caption-1-medium text-text-secondary">{formatDateTime(e.createdAt)}</td>
                        <td className="px-3 py-2.5 font-semibold text-text-primary">{e.customerName}</td>
                        <td className="px-3 py-2.5">
                          <span className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-caption-2-semibold", tone)}>
                            <Icon className="h-3 w-3" /> {e.event}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-caption-1-medium text-text-secondary">
                          {parts.length === 0 ? (
                            <span className="text-text-tertiary">—</span>
                          ) : (
                            parts.map((p, i) => (
                              <div key={i}>{p.includes(" → ") ? <Change text={p} /> : p}</div>
                            ))
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-text-secondary">
                          {e.actorName}
                          {e.actorRole && <span className="block text-[11px] text-text-tertiary">{e.actorRole}</span>}
                        </td>
                      </tr>
                    );
                  }}
                </PagedTbody>
              </table>
            </div>
          </>
        )}
      </div>
      {preview && (
        <ExportPreviewDialog
          title={viewTitle}
          filename={preview.filename}
          blob={preview.blob}
          sheets={preview.sheets}
          onClose={() => setPreview(null)}
        />
      )}
    </Dialog>
  );
}

/** "Hire Amount ₹22,000 → ₹24,000": the label and old value muted, the new value bold. */
function Change({ text }: { text: string }) {
  const arrow = text.indexOf(" → ");
  const left = text.slice(0, arrow);
  const after = text.slice(arrow + 3);
  return (
    <span>
      <span className="text-text-tertiary">{left}</span>
      <span className="px-1 text-text-tertiary">→</span>
      <span className="font-semibold text-text-primary">{after}</span>
    </span>
  );
}
