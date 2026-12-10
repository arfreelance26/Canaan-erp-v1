"use client";

import { useEffect, useState } from "react";
import {
  RiSearchLine as Search, RiArrowLeftLine as Back, RiDownloadLine as Download, RiLoader4Line as Loader,
  RiRoadMapLine as Journey,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { inputClass } from "@/components/ui/Field";
import { showError, showSuccess } from "@/lib/feedback";
import { journeyOverviewApi, tripsApi, customersApi } from "@/lib/api";
import type { JourneyOverview, JourneyOverviewHit } from "@/types/journey-overview";
import type { OverviewDocsInput } from "@/lib/trip-overview-pdf";
import { dmy, money } from "@/lib/report-pdf-kit";

/** Journey Overview Report: pick a journey (any of its trips), then one report
 *  of the whole journey from booking to profit. `trip`: open that journey straight
 *  away (Journey Profitability's journey window). */
export function JourneyOverviewReportDialog({ onClose, trip }: { onClose: () => void; trip?: string }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<JourneyOverviewHit[] | null>(null);
  const [picked, setPicked] = useState<string | null>(trip ?? null);
  const [jo, setJo] = useState<JourneyOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [making, setMaking] = useState(false);
  const [withDocs, setWithDocs] = useState(true);

  // Journeys to pick from (latest first), narrowed as the user types.
  useEffect(() => {
    if (picked) return;
    const t = setTimeout(() => {
      journeyOverviewApi.search(q.trim()).then(setHits).catch(() => setHits([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q, picked]);

  async function open(tripId: string) {
    setPicked(tripId);
    setJo(null);
    setLoading(true);
    try {
      setJo(await journeyOverviewApi.get(tripId));
    } catch (e) {
      showError(e instanceof Error ? e.message : "Couldn't load this journey.");
      setPicked(null);
    } finally {
      setLoading(false);
    }
  }

  // Opened from a journey: load it straight away.
  useEffect(() => {
    if (trip) void open(trip);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trip]);

  async function download() {
    if (!jo) return;
    setMaking(true);
    try {
      let docs: (OverviewDocsInput | null)[] | null = null;
      if (withDocs) {
        const customers = await customersApi.list().catch(() => []);
        docs = await Promise.all(jo.trips.map(async (ov) => {
          const id = String(ov.trip.id);
          const [t, closure, sheet, invoiceRaw] = await Promise.all([
            tripsApi.get(id).catch(() => null),
            ov.trip.has_closure ? tripsApi.getClosure(id).catch(() => null) : Promise.resolve(null),
            ov.trip.has_sheet ? tripsApi.getSheet(id).catch(() => null) : Promise.resolve(null),
            ov.trip.has_invoice ? tripsApi.getInvoice(id).catch(() => null) : Promise.resolve(null),
          ]);
          return { trip: t, closure, sheet, invoiceRaw, customer: t ? customers.find((c) => c.id === t.customerId) : undefined };
        }));
      }
      const { buildJourneyOverviewPdf } = await import("@/lib/journey-overview-pdf");
      await buildJourneyOverviewPdf(jo, docs);
      showSuccess(`Journey Overview Report for ${jo.head.trip_id} saved.`);
    } catch (e) {
      showError(e instanceof Error ? e.message : "Couldn't make the report.");
    } finally {
      setMaking(false);
    }
  }

  const back = () => { setPicked(null); setJo(null); };

  return (
    <Dialog open onClose={() => !making && onClose()} title="Journey Overview Report" className="max-w-3xl">
      {!picked ? (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-secondary">
            Type or pick any trip of the journey. The report follows the Outstation trip and its Return Loads from booking to profit,
            with every empty run.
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
                placeholder="Trip ID (e.g. TRP-2625 or 2625), booking or container no"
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
              <p className="py-6 text-center text-sm text-text-tertiary">Loading journeys…</p>
            ) : hits.length === 0 ? (
              <p className="py-6 text-center text-sm text-text-tertiary">No journeys match. Only Outstation trips and their Return Loads make a journey.</p>
            ) : hits.map((h) => (
              <button key={h.id} type="button" onClick={() => void open(h.trip_id)}
                className="flex items-center gap-3 rounded-xl border border-separator-border bg-background-primary-default p-3 text-left transition hover:border-accent-border hover:bg-accent-surface">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-accent-border bg-accent-surface text-accent-text">
                  <Journey className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-body-semibold text-text-primary">{h.trip_id}</span>
                    <span className="rounded-full bg-fill-2 px-2 py-0.5 text-caption-2-semibold text-text-secondary">
                      {h.trips.length > 1 ? `${h.trips.length} trips` : "No Return Load"}
                    </span>
                    {h.trips.length > 1 && <span className="text-caption-1-regular text-text-tertiary">{h.trips.slice(1).join(", ")}</span>}
                  </span>
                  <span className="block truncate text-caption-1-regular text-text-secondary">{h.route.join(" → ")}</span>
                  <span className="block truncate text-caption-2-regular text-text-tertiary">
                    {[h.truck, h.date ? dmy(h.date) : "", h.status].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {!trip && (
            <button type="button" onClick={back} disabled={making}
              className="flex w-fit items-center gap-1 text-caption-1-semibold text-accent-text hover:underline disabled:opacity-50">
              <Back className="size-4" /> All journeys
            </button>
          )}
          {loading || !jo ? (
            <p className="flex items-center justify-center gap-2 py-10 text-sm text-text-tertiary">
              <Loader className="size-4 animate-spin" /> Gathering {picked}&apos;s journey…
            </p>
          ) : (
            <Summary jo={jo} />
          )}
          <label className="flex w-fit cursor-pointer items-center gap-2 text-caption-1-medium text-text-primary">
            <input type="checkbox" checked={withDocs} disabled={making} onChange={(e) => setWithDocs(e.target.checked)}
              className="size-4 accent-[var(--accent-solid)]" />
            Include documents (each trip&apos;s Invoice, CAB, DAB and LR)
          </label>
          <div className="flex justify-end gap-2 border-t border-separator-border pt-4">
            <button type="button" onClick={onClose} disabled={making}
              className="rounded-lg border border-border-button-default px-4 py-2 text-body-medium text-text-primary hover:bg-fill-2 disabled:opacity-50">
              Close
            </button>
            <button type="button" onClick={() => void download()} disabled={!jo || making}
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
function Summary({ jo }: { jo: JourneyOverview }) {
  const m = jo.money;
  const verified = jo.trips.filter((t) => t.verification.status === "verified").length;
  const invoiced = jo.trips.filter((t) => t.invoice.state === "invoiced" || t.invoice.state === "not_required").length;
  const emptyKm = m ? (m.empty_run?.km ?? 0) + (m.gap_km ?? 0) : null;
  const sheetKm = jo.journey?.sheet_km ?? null;
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-xl border border-separator-border bg-background-secondary-default p-4">
        <p className="text-body-semibold text-text-primary">
          {jo.head.trip_id} · {[jo.trips[0]?.trip.origin, ...jo.trips.map((t) => t.trip.destination)].join(" → ")}
        </p>
        <p className="text-caption-1-regular text-text-secondary">
          {[jo.head.is_journey ? `Outstation + ${jo.trips.length - 1} Return Load${jo.trips.length > 2 ? "s" : ""}` : "Outstation, no Return Load",
            jo.names.truck, jo.drivers.join(", ")].filter(Boolean).join(" · ")}
        </p>
      </div>
      <div className="rounded-xl border border-separator-border px-4 py-1">
        <Row label="Trips" value={jo.trips.map((t) => t.trip.trip_id).join(", ")} />
        <Row label="Km planned · on the sheet" value={`${jo.plan ? `${Math.round(jo.plan.km)} km` : "-"} · ${sheetKm ? `${Math.round(sheetKm)} km` : "Not entered yet"}`}
          tone={sheetKm ? undefined : "warn"} />
        <Row label="Empty km (on the sheet and between sheets)" value={emptyKm != null ? `${Math.round(emptyKm)} km` : "-"} />
        <Row label="Hire" value={m ? money(m.hire) : "-"} />
        <Row label="Verified · Invoiced" value={`${verified} of ${jo.trips.length} · ${invoiced} of ${jo.trips.length}`}
          tone={verified === jo.trips.length && invoiced === jo.trips.length ? "good" : "warn"} />
        <Row label="Result" value={m?.final_profit != null ? `${m.final_profit >= 0 ? "Profit" : "Loss"} · ${money(m.final_profit)}` : "Not judged yet"}
          tone={m?.final_profit == null ? undefined : m.final_profit >= 0 ? "good" : "bad"} />
      </div>
      <p className="text-caption-2-regular text-text-tertiary">
        The PDF shows the route as it was run (loaded and empty), where the hire went, the odometer, planned against run,
        each trip&apos;s paperwork and the journey&apos;s profit part by part: the same figures as its Journey row on Profitability.
      </p>
    </div>
  );
}
