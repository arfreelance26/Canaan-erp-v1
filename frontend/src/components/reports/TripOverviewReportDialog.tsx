"use client";

import { useEffect, useState } from "react";
import {
  RiSearchLine as Search, RiArrowLeftLine as Back, RiDownloadLine as Download, RiLoader4Line as Loader,
  RiRouteLine as Route,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { inputClass } from "@/components/ui/Field";
import { showError, showSuccess } from "@/lib/feedback";
import { tripOverviewApi, tripsApi, customersApi } from "@/lib/api";
import type { TripOverview, TripOverviewHit } from "@/types/trip-overview";
import { dmy, money } from "@/lib/report-pdf-kit";

/** Reports Center → Trip Overview Report: pick a trip, then one report from booking to profit. */
export function TripOverviewReportDialog({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<TripOverviewHit[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [ov, setOv] = useState<TripOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [making, setMaking] = useState(false);

  // Trips to pick from (latest first), narrowed as the user types.
  useEffect(() => {
    if (picked) return;
    const t = setTimeout(() => {
      tripOverviewApi.search(q.trim()).then(setHits).catch(() => setHits([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q, picked]);

  async function open(tripId: string) {
    setPicked(tripId);
    setOv(null);
    setLoading(true);
    try {
      setOv(await tripOverviewApi.get(tripId));
    } catch (e) {
      showError(e instanceof Error ? e.message : "Couldn't load this trip.");
      setPicked(null);
    } finally {
      setLoading(false);
    }
  }

  async function download() {
    if (!ov) return;
    setMaking(true);
    try {
      const id = String(ov.trip.id);
      const [trip, closure, sheet, invoiceRaw, customers] = await Promise.all([
        tripsApi.get(id).catch(() => null),
        ov.trip.has_closure ? tripsApi.getClosure(id).catch(() => null) : Promise.resolve(null),
        ov.trip.has_sheet ? tripsApi.getSheet(id).catch(() => null) : Promise.resolve(null),
        ov.trip.has_invoice ? tripsApi.getInvoice(id).catch(() => null) : Promise.resolve(null),
        customersApi.list().catch(() => []),
      ]);
      const customer = trip ? customers.find((c) => c.id === trip.customerId) : undefined;
      const { buildTripOverviewPdf } = await import("@/lib/trip-overview-pdf");
      await buildTripOverviewPdf(ov, { trip, closure, sheet, customer, invoiceRaw });
      showSuccess(`Trip Overview Report for ${ov.trip.trip_id} saved.`);
    } catch (e) {
      showError(e instanceof Error ? e.message : "Couldn't make the report.");
    } finally {
      setMaking(false);
    }
  }

  const back = () => { setPicked(null); setOv(null); };

  return (
    <Dialog open onClose={() => !making && onClose()} title="Trip Overview Report" className="max-w-3xl">
      {!picked ? (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-secondary">
            Type or pick a trip. The report follows it from booking to profit, with its documents attached.
          </p>
          <form
            onSubmit={(e) => { e.preventDefault(); if (q.trim()) void open(q.trim()); }}
            className="flex gap-2"
          >
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-text-tertiary" />
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Trip ID (e.g. TRP-1490 or 1490), booking or container no"
                className={`${inputClass} pl-9`}
              />
            </div>
            <button type="submit" disabled={!q.trim()}
              className="rounded-lg bg-accent-solid px-4 py-2 text-body-semibold text-on-solid hover:bg-accent-solid-hover disabled:opacity-50">
              Open
            </button>
          </form>
          <div className="flex max-h-[55vh] flex-col gap-2 overflow-y-auto">
            {hits === null ? (
              <p className="py-6 text-center text-sm text-text-tertiary">Loading trips…</p>
            ) : hits.length === 0 ? (
              <p className="py-6 text-center text-sm text-text-tertiary">No trips match.</p>
            ) : hits.map((h) => (
              <button key={h.id} type="button" onClick={() => void open(h.trip_id)}
                className="flex items-center gap-3 rounded-xl border border-separator-border bg-background-primary-default p-3 text-left transition hover:border-accent-border hover:bg-accent-surface">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-teal-border bg-teal-surface text-teal-text">
                  <Route className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-body-semibold text-text-primary">{h.trip_id}</span>
                    <span className="rounded-full bg-fill-2 px-2 py-0.5 text-caption-2-semibold text-text-secondary">{h.status}</span>
                    {h.category && <span className="text-caption-1-regular text-text-tertiary">{h.category}</span>}
                  </span>
                  <span className="block truncate text-caption-1-regular text-text-secondary">
                    {h.origin || "?"} → {h.destination || "?"}
                  </span>
                  <span className="block truncate text-caption-2-regular text-text-tertiary">
                    {[h.truck, h.date ? dmy(h.date) : "", h.booking_reference_no ? `Booking ${h.booking_reference_no}` : ""].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <button type="button" onClick={back} disabled={making}
            className="flex w-fit items-center gap-1 text-caption-1-semibold text-accent-text hover:underline disabled:opacity-50">
            <Back className="size-4" /> All trips
          </button>
          {loading || !ov ? (
            <p className="flex items-center justify-center gap-2 py-10 text-sm text-text-tertiary">
              <Loader className="size-4 animate-spin" /> Gathering {picked}…
            </p>
          ) : (
            <Summary ov={ov} />
          )}
          <div className="flex justify-end gap-2 border-t border-separator-border pt-4">
            <button type="button" onClick={onClose} disabled={making}
              className="rounded-lg border border-border-button-default px-4 py-2 text-body-medium text-text-primary hover:bg-fill-2 disabled:opacity-50">
              Close
            </button>
            <button type="button" onClick={() => void download()} disabled={!ov || making}
              className="flex items-center gap-1.5 rounded-lg bg-accent-solid px-4 py-2 text-body-semibold text-on-solid hover:bg-accent-solid-hover disabled:opacity-50">
              {making ? <Loader className="size-4 animate-spin" /> : <Download className="size-4" />}
              {making ? "Making the PDF…" : "Download PDF"}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function Row({ label, value, tone }: { label: string; value: string; tone?: "good" | "bad" | "warn" }) {
  const cls = tone === "good" ? "text-success-text" : tone === "bad" ? "text-danger-text" : tone === "warn" ? "text-warning-text" : "text-text-primary";
  return (
    <div className="flex items-start justify-between gap-4 border-b border-separator-border py-2 last:border-0">
      <span className="text-caption-1-regular text-text-secondary">{label}</span>
      <span className={`text-right text-caption-1-semibold ${cls}`}>{value}</span>
    </div>
  );
}

/** What the PDF will say, in brief. */
function Summary({ ov }: { ov: TripOverview }) {
  const { km, pl, invoice, verification: v, in_trip: it, sheet_handover: h } = ov;
  const repairs = { unchecked: "Not checked yet", none: "No In-Trip Repair", repairs: `${it.repair_count} entered, not marked complete`,
    complete: `${it.repair_count} waiting for verification`, verified: `${it.repair_count} verified`, returned: "Sent back" }[it.status] ?? it.status;
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-xl border border-separator-border bg-background-secondary-default p-4">
        <p className="text-body-semibold text-text-primary">{ov.trip.trip_id} · {ov.trip.origin} → {ov.trip.destination}</p>
        <p className="text-caption-1-regular text-text-secondary">
          {[ov.trip.category, ov.names.truck, ov.names.driver, ov.names.customer].filter(Boolean).join(" · ")}
        </p>
      </div>
      <div className="rounded-xl border border-separator-border px-4 py-1">
        <Row label="Booked" value={`${ov.booking.created_by ?? "Not recorded"} · ${ov.booking.created_at ? dmy(ov.booking.created_at) : "-"}`} />
        <Row label="Estimated Km by the API" value={km.api_km != null ? `${km.api_km} km${km.round_trip ? " · Round trip" : ""}` : km.api_error ?? "-"} tone={km.api_km == null ? "warn" : undefined} />
        <Row label="Actual Approx Km" value={km.approx_km != null ? `${km.approx_km} km${km.round_trip ? " · Round trip" : ""}${km.difference_pct != null ? ` (${km.difference_pct > 0 ? "+" : ""}${km.difference_pct}%)` : ""}` : "-"}
          tone={km.difference_pct != null && Math.abs(km.difference_pct) > 15 ? "bad" : undefined} />
        <Row label="Trip closed" value={ov.trip.has_closure ? "Yes" : "Not yet"} />
        <Row label="Trip sheet" value={h.received ? `Received by ${h.received_by ?? "-"}` : h.collected ? `Delivered by ${h.collected_by ?? "-"}` : ov.trip.has_sheet ? "Entered" : "Not yet"} />
        <Row label="In-Trip Repairs" value={`${repairs}${it.total_cost ? ` · ${money(it.total_cost)}` : ""}`} />
        <Row label="Verification" value={v.decided_by ? `${v.status} by ${v.decided_by}` : v.status} tone={v.status === "verified" ? "good" : v.status === "rejected" ? "bad" : "warn"} />
        <Row label="Invoice" value={invoice.state === "invoiced" ? `Invoiced · ${invoice.invoice_no ?? ""}` : invoice.state === "waived" ? `Waived · ${invoice.waived_reason ?? ""}` : invoice.state === "not_required" ? "Not needed" : "Not invoiced yet"} />
        {ov.journey && <Row label="Journey" value={ov.journey.has_return ? `${ov.journey.trips.length - 1} Return Load(s)` : "No Return Load"} />}
        <Row label="Result" value={pl?.result ? `${pl.result} · ${money(pl.final_profit)}` : "Not judged yet"}
          tone={pl?.result === "Profit" ? "good" : pl?.result === "Loss" ? "bad" : undefined} />
      </div>
      <p className="text-caption-2-regular text-text-tertiary">
        The PDF lists every field from the Trip Form, Close Trip and Trip Sheet with who entered or changed each one,
        then the Invoice, CAB, DAB and LR on pages of their own.
      </p>
    </div>
  );
}
