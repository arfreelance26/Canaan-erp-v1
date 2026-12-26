"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { RiAddLine, RiArrowLeftLine, RiSparklingLine } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClassLower } from "@/components/ui/Field";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { Segmented } from "@/components/ui/Segmented";
import { aiFillApi, customersApi } from "@/lib/api";
import { showError, showSuccess } from "@/lib/feedback";
import { cx } from "@/utils/cx";
import type { AiBooking, AiLine, AiPicked } from "@/types/ai-fill";
import type { Customer } from "@/types/customer";
import type { CustomerDestination } from "@/types/customer-destination";
import type { CustomerPricing } from "@/types/customer-pricing";
import { Notes } from "./Notes";
import { PhotoPicker } from "./PhotoPicker";

const CustomerFormDialog = dynamic(() => import("@/components/customers/CustomerFormDialog").then((m) => m.CustomerFormDialog));
const CustomerDestinationFormDialog = dynamic(() => import("@/components/customers/CustomerDestinationFormDialog").then((m) => m.CustomerDestinationFormDialog));
const CustomerPricingFormDialog = dynamic(() => import("@/components/customers/CustomerPricingFormDialog").then((m) => m.CustomerPricingFormDialog));

/** The review lines a choice can be made on, and the name the server knows it by. */
const PICKS: Record<string, keyof AiPicked> = {
  customer: "customer_id", route: "route_id", container_specification: "container_specification",
  cargo_classification: "cargo_classification", trip_category: "trip_category", vehicle_id: "vehicle_id",
};

const BADGE: Record<AiLine["status"], { label: string; tone: string }> = {
  ok: { label: "Matched", tone: "bg-success-surface text-success-text" },
  check: { label: "Check", tone: "bg-warning-surface text-warning-text" },
  pick: { label: "Pick one", tone: "bg-danger-surface text-danger-text" },
  missing: { label: "Missing", tone: "bg-danger-surface text-danger-text" },
  info: { label: "Noted", tone: "bg-background-secondary-default text-text-secondary" },
};

/**
 * Assign Trips: a pasted message (or its photo) becomes a filled Assign Trip form.
 * It shows what the message says beside the record it was matched to; new
 * customers, routes and prices are added with the ERP's own forms. Nothing is
 * booked here: "Open the form" hands over to the normal form.
 */
export function PasteBookingDialog({ start, seenBefore = null, customers, onCustomer, onClose, onOpenForm, onRead }: {
  /** Bookings read earlier, to go on with: the next trip of a 5 x 20, or what the assistant read. */
  start: AiBooking[] | null;
  seenBefore?: string | null;
  customers: Customer[];
  onCustomer: (customer: Customer) => void;
  onClose: () => void;
  onOpenForm: (booking: AiBooking) => void;
  /** A message was read: the page's list of open jobs changed. */
  onRead: () => void;
}) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [bookings, setBookings] = useState<AiBooking[]>(start ?? []);
  const [at, setAt] = useState(0);
  /** The truck picked by hand, per booking. */
  const [trucks, setTrucks] = useState<Record<number, string>>({});
  const [seen, setSeen] = useState<string | null>(seenBefore);
  const [busy, setBusy] = useState<"reading" | "matching" | null>(null);
  const [adding, setAdding] = useState<"customer" | "route" | "price" | null>(null);
  const [routes, setRoutes] = useState<CustomerDestination[]>([]);
  const [prices, setPrices] = useState<CustomerPricing[]>([]);
  const booking = bookings[at];
  const customerId = booking?.prefill.customerId;

  // The route and price forms check against what the customer already has.
  useEffect(() => {
    if (!customerId) return;
    let live = true;
    Promise.all([customersApi.listDestinations(customerId), customersApi.listPricing(customerId)])
      .then(([r, p]) => { if (live) { setRoutes(r); setPrices(p); } })
      .catch(() => {});
    return () => { live = false; };
  }, [customerId]);

  async function read() {
    setBusy("reading");
    try {
      const found = await aiFillApi.readBooking(text, files);
      setBookings(found.bookings);
      setSeen(found.seenBefore);
      setAt(0);
      onRead();
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't read this.");
    } finally {
      setBusy(null);
    }
  }

  async function match(picked: AiPicked) {
    if (!booking) return;
    setBusy("matching");
    try {
      // A picked truck belongs to this trip only, so the server doesn't keep it: send it each time.
      const vehicle = picked.vehicle_id ?? trucks[booking.id];
      if (vehicle) setTrucks((all) => ({ ...all, [booking.id]: vehicle }));
      const next = await aiFillApi.match(booking.id, { ...picked, ...(vehicle ? { vehicle_id: vehicle } : {}) });
      setBookings((all) => all.map((b) => (b.id === next.id ? next : b)));
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't match this.");
    } finally {
      setBusy(null);
    }
  }

  async function add(save: () => Promise<{ picked: AiPicked; done: string }>) {
    try {
      const { picked, done } = await save();
      setAdding(null);
      showSuccess(done);
      await match(picked);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to save.");
    }
  }

  const route = routes.find((r) => r.id === booking?.prefill.customerDestinationId);
  const nth = booking && booking.total > 1 ? `Trip ${booking.booked.length + 1} of ${booking.total}` : null;

  return (
    <>
      <Dialog open={!adding} onClose={onClose} title={booking ? "Check the booking" : "Paste booking details"} className="max-w-3xl">
        {!booking ? (
          <div className="flex flex-col gap-5">
            <Field label="Booking details">
              <textarea value={text} onChange={(e) => setText(e.target.value)} rows={11} maxLength={6000} disabled={busy !== null} autoFocus
                placeholder="Paste the message here, just as it was sent." className={cx(inputClassLower, "resize-y")} />
            </Field>
            <Field label="Or photos of it" group>
              <PhotoPicker files={files} onChange={setFiles} disabled={busy !== null} />
            </Field>
            <div className="flex items-center justify-end gap-3">
              {busy && <p role="status" className="me-auto text-body-2-regular text-text-secondary">Reading… this takes up to a minute.</p>}
              <Button variant="secondary" onClick={onClose}>Cancel</Button>
              <Button leadingIcon={RiSparklingLine} disabled={busy !== null || (!text.trim() && files.length === 0)} onClick={read}>{busy ? "Reading…" : "Read"}</Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4" aria-busy={busy !== null}>
            {bookings.length > 1 && (
              <Segmented label="Bookings in this message" value={String(at)} onChange={(v) => setAt(Number(v))}
                options={bookings.map((b, i) => ({ value: String(i), label: b.customerSaid || `Booking ${i + 1}` }))} />
            )}
            {nth && (
              <p className="text-body-regular text-text-secondary">
                <span className="text-body-semibold text-text-primary">{nth}.</span>{" "}
                {booking.booked.length === 0 && `Book this one first. Then you'll be asked about the other ${booking.total - 1}.`}
              </p>
            )}
            <Notes tone="danger" title="The ERP won't take this booking yet" items={booking.problems} />
            <Notes tone="warning" title="Look at this first" items={[...(seen ? [seen] : []), ...booking.warnings]} />
            <Notes tone="info" title="Not clear in the message" items={booking.unclear} />

            <div className="divide-y divide-separator-border rounded-2xl border border-border-button-default">
              {booking.lines.map((l) => (
                <Line key={l.key} line={l} busy={busy !== null} value={valueOf(l, booking)} onPick={(v) => match({ [PICKS[l.key]]: v })}>
                  {l.key === "customer" && booking.newCustomer && (
                    <Button size="small" variant="secondary" leadingIcon={RiAddLine} onClick={() => setAdding("customer")}>New customer</Button>
                  )}
                  {l.key === "route" && booking.newRoute && (
                    <Button size="small" variant="secondary" leadingIcon={RiAddLine} onClick={() => setAdding("route")}>New route</Button>
                  )}
                  {l.addPrice && (
                    <Button size="small" variant="secondary" leadingIcon={RiAddLine} disabled={!route} onClick={() => setAdding("price")}>Add price</Button>
                  )}
                </Line>
              ))}
            </div>

            {booking.text && (
              <details className="rounded-xl border border-border-button-default px-4 py-3">
                <summary className="cursor-pointer text-body-medium text-text-secondary">The message</summary>
                <p className="mt-2 whitespace-pre-wrap text-body-2-regular text-text-primary">{booking.text}</p>
              </details>
            )}
            <div className="flex flex-wrap items-center justify-end gap-3">
              {booking.waitingFor.length > 0 && (
                <p className="me-auto text-body-2-regular text-text-secondary">Still needed: {booking.waitingFor.join(", ")}</p>
              )}
              {!start && <Button variant="secondary" leadingIcon={RiArrowLeftLine} disabled={busy !== null} onClick={() => setBookings([])}>Back</Button>}
              <Button disabled={busy !== null || !booking.prefill.customerId} onClick={() => onOpenForm(booking)}>
                {busy ? "Checking…" : "Open the form"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      {adding === "customer" && booking?.newCustomer && (
        <CustomerFormDialog open initialData={null} prefill={booking.newCustomer} onClose={() => setAdding(null)}
          onSave={(c) => add(async () => {
            const made = await customersApi.create(c);
            onCustomer(made);
            return { picked: { customer_id: made.id }, done: `${made.name} added to Our Customers.` };
          })} />
      )}
      {adding === "route" && booking?.newRoute && (
        <CustomerDestinationFormDialog open initialData={null} customers={customers} destinations={routes} onClose={() => setAdding(null)}
          prefill={booking.newRoute as Partial<CustomerDestination>}
          onSave={(r) => add(async () => {
            const made = await customersApi.createDestination(r.customerId, r);
            setRoutes((all) => [...all, made]);
            return { picked: made.customerId === booking.newRoute?.customerId ? { route_id: made.id } : {}, done: "Route added." };
          })} />
      )}
      {adding === "price" && route && (
        <CustomerPricingFormDialog open initialData={null} customers={customers} destinations={routes} existingPricing={prices} onClose={() => setAdding(null)}
          prefill={{ customerId: route.customerId, customerDestinationId: route.id, customerDestination: route.destinationName ?? route.destinationAddress ?? "" }}
          onSave={(p) => add(async () => {
            const made = await customersApi.createPricing(p.customerId, p);
            setPrices((all) => [...all, made]);
            return { picked: {}, done: "Price added." };
          })} />
      )}
    </>
  );
}

function valueOf(line: AiLine, booking: AiBooking): string {
  const v = {
    customer: booking.prefill.customerId, route: booking.prefill.customerDestinationId, container_specification: booking.prefill.containerSpecification,
    cargo_classification: booking.prefill.cargoClassification, trip_category: booking.prefill.tripCategory, vehicle_id: booking.prefill.vehicleId,
  }[line.key];
  return v ?? "";
}

function Line({ line, value, busy, onPick, children }: { line: AiLine; value: string; busy: boolean; onPick: (value: string) => void; children?: React.ReactNode }) {
  const [changing, setChanging] = useState(false);
  const canPick = line.key in PICKS && line.options.length > 0;
  const asks = line.status === "pick" || line.status === "missing";
  return (
    <div className="grid gap-x-4 gap-y-2 px-4 py-3 sm:grid-cols-[8.5rem_1fr_auto]">
      <div>
        <p className="text-body-medium text-text-primary">{line.label}</p>
        <span className={cx("mt-1 inline-block rounded-full px-2 py-0.5 text-caption-1-semibold", BADGE[line.status].tone)}>{BADGE[line.status].label}</span>
      </div>
      <div className="min-w-0">
        {line.shows && <p className="whitespace-pre-wrap break-words text-body-medium text-text-primary">{line.shows}</p>}
        {line.said && line.said !== line.shows && <p className="break-words text-body-2-regular text-text-secondary">Message: “{line.said}”</p>}
        {line.note && <p className={cx("text-body-2-regular", asks || line.status === "check" ? "text-warning-text" : "text-text-tertiary")}>{line.note}</p>}
        {canPick && (asks || changing) && (
          <div className="mt-2">
            <GlassCombobox strictSelect value={value} disabled={busy} options={line.options} placeholder={`Pick the ${line.label.toLowerCase()}`}
              onChange={(v) => { if (v && v !== value) { setChanging(false); onPick(v); } }} />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {canPick && !asks && !changing && line.options.length > 1 && <Button size="small" variant="ghost" disabled={busy} onClick={() => setChanging(true)}>Change</Button>}
        {children}
      </div>
    </div>
  );
}
