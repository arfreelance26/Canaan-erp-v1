"use client";

import { useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { RiImageLine as ImageIcon, RiErrorWarningLine as WarnIcon, RiAddLine as Plus, RiCloseCircleLine as NotUsed, RiSmartphoneLine as PhoneIcon, RiPencilLine as EditIcon } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClassLower } from "@/components/ui/Field";
import { EmptyState } from "@/components/ui/EmptyState";
import { driverAdBlueApi, driverFuelApi, type AdBlueManufacturer, type DriverFuelFill, type DriverFuelPhoto } from "@/lib/api";
import type { Truck } from "@/types/truck";
import { showError, showSuccess, prompt } from "@/lib/feedback";
import { formatDateTime } from "@/lib/format-date";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { cn } from "@/lib/utils";

const FileViewer = dynamic(() => import("@/components/ui/FileViewer").then((m) => m.FileViewer));
const FuelLogFormDialog = dynamic(() => import("@/components/fleet/FuelLogFormDialog").then((m) => m.FuelLogFormDialog));
const AdBlueLogFormDialog = dynamic(() => import("@/components/fleet/AdBlueLogFormDialog").then((m) => m.AdBlueLogFormDialog));

/** DIESEL: Fuel History's Driver Fills; ADBLUE: AdBlue History's (2026-12-20, the same flow). */
export type DriverFillFluid = "DIESEL" | "ADBLUE";
const fillsApi = (fluid: DriverFillFluid) => (fluid === "ADBLUE" ? driverAdBlueApi : driverFuelApi);

const PHOTOS: { key: DriverFuelPhoto; label: string }[] = [
  { key: "odometer", label: "Odometer" },
  { key: "pump", label: "Pump" },
  { key: "bill", label: "Bill" },
];

const km = (n: number) => n.toLocaleString("en-IN");
export const driverFillRupees = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** The date a fill was sent, as YYYY-MM-DD in India: the Fuel Log date it starts with. */
function sentDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

/** The three photo buttons of a fill; each opens the photo. */
export function DriverFillPhotos({ fill, onOpen }: { fill: DriverFuelFill; onOpen: (fill: DriverFuelFill, which: DriverFuelPhoto) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {PHOTOS.map((p) => (
        <button
          key={p.key}
          type="button"
          onClick={() => onOpen(fill, p.key)}
          className="inline-flex items-center gap-1 rounded-full border border-border-button-default bg-background-primary-default px-2.5 py-1 text-caption-1-medium text-text-primary transition hover:bg-fill-2"
        >
          <ImageIcon className="h-3.5 w-3.5 text-text-secondary" /> {p.label}
        </button>
      ))}
    </div>
  );
}

/** "Below the truck's last reading (1,25,300 km)" when the driver confirmed an odd km. */
export function driverKmNote(fill: DriverFuelFill): string | null {
  if (fill.kmCheck === "low") return `Below the truck's last reading${fill.refKm ? ` (${km(fill.refKm)} km)` : ""}`;
  if (fill.kmCheck === "high") return `Far above the truck's last reading${fill.refKm ? ` (${km(fill.refKm)} km)` : ""}`;
  return null;
}

/** "Edited by Priya · 20-12-2026, 3:10 PM", and what the driver first sent. */
export function DriverFillEdited({ fill }: { fill: DriverFuelFill }) {
  if (!fill.editedBy) return null;
  const d = fill.driverValues;
  const sent = d
    ? [`${km(d.odometer)} km`, `${d.litres} L`, d.rate != null ? `₹${d.rate.toFixed(2)}/L` : null, d.amount != null ? driverFillRupees(d.amount) : null]
        .filter(Boolean).join(" · ")
    : null;
  return (
    <div className="mt-1 flex flex-col gap-0.5">
      <span className="inline-flex w-fit items-center gap-1 rounded-full bg-warning-surface px-2 py-0.5 text-caption-2-semibold text-warning-text">
        <EditIcon className="h-3.5 w-3.5" /> Edited by {fill.editedBy}{fill.editedAt ? ` · ${formatDateTime(fill.editedAt)}` : ""}
      </span>
      {sent && <span className="text-caption-2-medium text-text-tertiary">Driver sent: {sent}</span>}
    </div>
  );
}

/** Above the Add form: who sent the fill, what they typed, and its photos. */
function DriverFillHeader({ fill, fluid, onOpenPhoto }: {
  fill: DriverFuelFill;
  fluid: DriverFillFluid;
  onOpenPhoto: (fill: DriverFuelFill, which: DriverFuelPhoto) => void;
}) {
  const kmNote = driverKmNote(fill);
  return (
    <div className="mb-5 flex flex-col gap-2 rounded-lg border border-accent-border bg-accent-surface p-3">
      <p className="flex items-center gap-1.5 text-caption-1-semibold text-accent-text">
        <PhoneIcon className="h-4 w-4" />
        From {fill.driverName ?? "the driver"} · {formatDateTime(fill.sentAt)}{fill.tripId ? ` · ${fill.tripId}` : ""}
      </p>
      <p className="text-caption-1-medium text-text-secondary">
        {fill.amount != null
          ? `The driver typed ${fill.rate != null ? `₹${fill.rate.toFixed(2)} a litre and ` : ""}${driverFillRupees(fill.amount)} from the bill. Check it against the bill photo, and correct the km, litres or amount if the photos show otherwise.`
          : "Read the rate and total from the bill photo. Correct the km or litres if the photos show otherwise."}
        {fluid === "ADBLUE" ? " Photo 2 may be the pump screen or the AdBlue cans." : ""}
      </p>
      {kmNote && (
        <p className="flex items-center gap-1 text-caption-1-semibold text-warning-text">
          <WarnIcon className="h-3.5 w-3.5" /> {kmNote}. The driver said it was correct.
        </p>
      )}
      <DriverFillEdited fill={fill} />
      <DriverFillPhotos fill={fill} onOpen={onOpenPhoto} />
    </div>
  );
}

/** Correct what the driver typed, after looking at the photos. */
function EditFillDialog({ fill, fluid, onClose, onSaved, onOpenPhoto }: {
  fill: DriverFuelFill;
  fluid: DriverFillFluid;
  onClose: () => void;
  onSaved: () => void;
  onOpenPhoto: (fill: DriverFuelFill, which: DriverFuelPhoto) => void;
}) {
  const [odometer, setOdometer] = useState(String(fill.odometer));
  const [litres, setLitres] = useState(String(fill.litres));
  const [rate, setRate] = useState(fill.rate != null ? fill.rate.toFixed(2) : "");
  const [amount, setAmount] = useState(fill.amount != null ? String(fill.amount) : "");
  const [saving, setSaving] = useState(false);

  const l = parseFloat(litres), r = parseFloat(rate), a = parseFloat(amount);
  const expected = l > 0 && r > 0 ? Math.round(l * r * 100) / 100 : null;
  const mismatch = expected != null && a > 0 && Math.abs(expected - a) > Math.max(2, a * 0.01);

  async function save() {
    const km2 = Number(odometer);
    if (!Number.isInteger(km2) || km2 <= 0) return showError("Type the odometer as a whole number of km.");
    if (!(l > 0)) return showError("Type the litres.");
    if (fill.rate != null && !(r > 0)) return showError(`Type the ${fluid === "ADBLUE" ? "AdBlue" : "diesel"} rate per litre.`);
    if (fill.amount != null && !(a > 0)) return showError("Type the bill amount.");
    setSaving(true);
    try {
      await fillsApi(fluid).edit(fill.id, {
        truckId: fill.truckId,
        odometer: km2,
        litres: l,
        rate: rate.trim() ? r : null,
        amount: amount.trim() ? a : null,
      });
      showSuccess("Fill updated.");
      onSaved();
    } catch (err) {
      showError(err instanceof Error ? err.message : "Could not save the changes.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onClose={onClose} title="Edit Driver's Fill" className="sm:max-w-lg">
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-2 rounded-lg border border-accent-border bg-accent-surface p-3">
          <p className="flex items-center gap-1.5 text-caption-1-semibold text-accent-text">
            <PhoneIcon className="h-4 w-4" />
            {fill.truckNumber} · From {fill.driverName ?? "the driver"} · {formatDateTime(fill.sentAt)}
          </p>
          <p className="text-caption-1-medium text-text-secondary">
            Correct the numbers if the photos show otherwise. The fill will show it was edited by you, with what the driver sent.
          </p>
          <DriverFillPhotos fill={fill} onOpen={onOpenPhoto} />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Odometer (km)" required>
            <input className={inputClassLower} inputMode="numeric" value={odometer} onChange={(e) => setOdometer(e.target.value.replace(/\D/g, ""))} />
          </Field>
          <Field label="Litres" required>
            <input className={inputClassLower} inputMode="decimal" value={litres} onChange={(e) => setLitres(e.target.value.replace(/[^\d.]/g, ""))} />
          </Field>
          <Field label="Rate per litre (₹)" required={fill.rate != null}>
            <input className={inputClassLower} inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value.replace(/[^\d.]/g, ""))} />
          </Field>
          <Field label="Bill amount (₹)" required={fill.amount != null}>
            <input className={inputClassLower} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} />
          </Field>
        </div>
        {expected != null && (
          <p className={cn("text-caption-1-medium", mismatch ? "text-danger-text" : "text-text-secondary")}>
            Rate × litres = {driverFillRupees(expected)}{mismatch ? ". This does not match the bill amount." : ""}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 items-center rounded-full border border-border-button-default bg-background-primary-default px-4 text-caption-1-semibold text-text-primary transition hover:bg-fill-2"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={save}
            className="inline-flex h-9 items-center rounded-full bg-accent-solid px-4 text-caption-1-semibold text-on-solid shadow-sm transition hover:bg-accent-solid-hover disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** Fuel History → Driver Fills: the diesel fills drivers sent from the app,
 *  each with its odometer, pump and bill photos. "Add to Fuel History" opens the
 *  usual Enter Fuel Log form filled in from the fill; "Not used" sets it aside
 *  with a reason. Fills on a trip can also come in from that Trip Sheet. */
export function DriverFuelFillsDialog({ open, onClose, trucks, onChanged, fluid = "DIESEL", manufacturers = [] }: {
  open: boolean;
  onClose: () => void;
  trucks: Truck[];
  onChanged: () => void;
  fluid?: DriverFillFluid;
  /** AdBlue: the trucks' manufacturers (the Add form's rate note). */
  manufacturers?: AdBlueManufacturer[];
}) {
  const blue = fluid === "ADBLUE";
  const api = fillsApi(fluid);
  const history = blue ? "AdBlue History" : "Fuel History";
  const [show, setShow] = useState<"pending" | "all">("pending");
  const [fills, setFills] = useState<DriverFuelFill[] | null>(null);
  const [viewing, setViewing] = useState<{ fill: DriverFuelFill; which: DriverFuelPhoto } | null>(null);
  const [adding, setAdding] = useState<DriverFuelFill | null>(null);
  const [editing, setEditing] = useState<DriverFuelFill | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api.list({ status: show }).then(setFills).catch(() => setFills([]));
  }, [show, api]);

  useEffect(() => {
    if (open) load();
  }, [open, load]);
  useWebSocketEvent(blue ? "driver_adblue_updated" : "driver_fuel_updated", () => { if (open) load(); });

  const truckOf = (f: DriverFuelFill) => trucks.find((t) => t.id === f.truckId) ?? null;

  async function setAside(f: DriverFuelFill) {
    const reason = await prompt({
      title: `Not using this fill from ${f.driverName ?? "the driver"}?`,
      description: `${f.truckNumber} · ${km(f.odometer)} km · ${f.litres} L. It stays on record with your reason.`,
      inputLabel: "Why",
      placeholder: "e.g. Sent twice, or the bill photo is of another truck",
      confirmLabel: "Not used",
      required: true,
    });
    if (!reason?.trim()) return;
    try {
      await api.dismiss(f.id, reason.trim());
      showSuccess("Fill set aside.");
      load();
      onChanged();
    } catch (err) {
      showError(err instanceof Error ? err.message : "Could not set the fill aside.");
    }
  }

  async function add(f: DriverFuelFill, log: { date: string; odometer: string; litres: string; totalCost: string; fuelStation: string | null; mileageReason?: string | null }) {
    if (busy) return;
    setBusy(true);
    try {
      await driverFuelApi.add(f.id, log);
      setAdding(null);
      showSuccess(`Added to ${history}.`);
      load();
      onChanged();
    } catch (err) {
      showError(err instanceof Error ? err.message : "Could not add the fill.");
    } finally {
      setBusy(false);
    }
  }

  const addingTruck = adding ? truckOf(adding) : null;

  return (
    <>
      <Dialog open={open} onClose={onClose} title={blue ? "Drivers' AdBlue Fills" : "Drivers' Diesel Fills"} className="sm:max-w-4xl">
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-text-secondary">
              Fills drivers sent from the app. Check the photos, then add each one to {history}.
            </p>
            <div className="flex rounded-full border border-border-button-default bg-fill-1 p-0.5">
              {(["pending", "all"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => { setShow(s); setFills(null); }}
                  className={cn(
                    "rounded-full px-3.5 py-1 text-caption-1-semibold transition",
                    show === s ? "bg-background-primary-default text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary",
                  )}
                >
                  {s === "pending" ? "To check" : "All"}
                </button>
              ))}
            </div>
          </div>

          {fills === null ? (
            <p className="py-8 text-center text-sm text-text-tertiary">Loading fills…</p>
          ) : fills.length === 0 ? (
            <EmptyState
              size="compact"
              illustration="logistics"
              title={show === "pending" ? `No driver ${blue ? "AdBlue " : ""}fills to check` : `No driver ${blue ? "AdBlue " : ""}fills yet`}
            />
          ) : (
            <div className="max-h-[62vh] divide-y divide-separator-border overflow-auto rounded-lg border border-separator-border">
              {fills.map((f) => {
                const note = driverKmNote(f);
                return (
                  <div key={f.id} className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3">
                    <div className="min-w-[180px] flex-1">
                      <p className="text-body-semibold text-text-primary">{f.truckNumber}</p>
                      <p className="text-caption-1-medium text-text-secondary">
                        {f.driverName ?? f.driverId ?? "Driver"} · {formatDateTime(f.sentAt)}
                        {f.tripId ? ` · ${f.tripId}` : ""}
                      </p>
                      <DriverFillEdited fill={f} />
                    </div>
                    <div className="min-w-[120px]">
                      <p className="text-caption-2-semibold text-text-tertiary">Odometer</p>
                      <p className="text-body-semibold text-text-primary">{km(f.odometer)} km</p>
                      {note && (
                        <p className="mt-0.5 flex items-center gap-1 text-caption-2-semibold text-warning-text">
                          <WarnIcon className="h-3.5 w-3.5" /> {note}
                        </p>
                      )}
                    </div>
                    <div className="min-w-[80px]">
                      <p className="text-caption-2-semibold text-text-tertiary">Litres</p>
                      <p className="text-body-semibold text-text-primary">{f.litres} L</p>
                    </div>
                    <div className="min-w-[100px]">
                      <p className="text-caption-2-semibold text-text-tertiary">Bill amount</p>
                      <p className="text-body-semibold text-text-primary">{f.amount != null ? driverFillRupees(f.amount) : "—"}</p>
                      {(f.rate != null || (f.amount != null && f.litres > 0)) && (
                        <p className="text-caption-2-medium text-text-tertiary">₹{(f.rate ?? f.amount! / f.litres).toFixed(2)}/L</p>
                      )}
                    </div>
                    <DriverFillPhotos fill={f} onOpen={(fill, which) => setViewing({ fill, which })} />
                    <div className="ml-auto flex items-center gap-2">
                      {f.status === "pending" ? (
                        <>
                          <button
                            type="button"
                            onClick={() => setAside(f)}
                            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border-button-default bg-background-primary-default px-3.5 text-caption-1-semibold text-text-primary transition hover:bg-fill-2"
                          >
                            <NotUsed className="h-4 w-4" /> Not used
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditing(f)}
                            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border-button-default bg-background-primary-default px-3.5 text-caption-1-semibold text-text-primary transition hover:bg-fill-2"
                          >
                            <EditIcon className="h-4 w-4" /> Edit
                          </button>
                          <button
                            type="button"
                            disabled={!truckOf(f)}
                            title={truckOf(f) ? undefined : "This truck is not in the fleet any more"}
                            onClick={() => setAdding(f)}
                            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-accent-solid px-3.5 text-caption-1-semibold text-on-solid shadow-sm transition hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <Plus className="h-4 w-4" /> Add to {history}
                          </button>
                        </>
                      ) : f.status === "added" ? (
                        <span className="rounded-full bg-success-surface px-3 py-1 text-caption-1-semibold text-success-text">
                          In {history}{f.addedBy ? ` · ${f.addedBy}` : ""}
                        </span>
                      ) : (
                        <span title={f.dismissReason ?? undefined} className="rounded-full bg-fill-2 px-3 py-1 text-caption-1-semibold text-text-secondary">
                          Not used{f.dismissedBy ? ` · ${f.dismissedBy}` : ""}{f.dismissReason ? `: ${f.dismissReason}` : ""}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Dialog>

      {editing && (
        <EditFillDialog
          fill={editing}
          fluid={fluid}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); load(); onChanged(); }}
          onOpenPhoto={(fill, which) => setViewing({ fill, which })}
        />
      )}

      {adding && addingTruck && blue && (
        <AdBlueLogFormDialog
          open
          onClose={() => setAdding(null)}
          truck={addingTruck}
          manufacturer={manufacturers.find((m) => m.name.trim().toLowerCase() === (addingTruck.manufacturer ?? "").trim().toLowerCase()) ?? null}
          title="Add Driver's AdBlue Fill"
          saveLabel={busy ? "Adding…" : "Add to AdBlue History"}
          initial={{
            date: sentDay(adding.sentAt),
            odometer: String(adding.odometer),
            litres: String(adding.litres),
            pricePerLitre: adding.rate != null ? adding.rate.toFixed(2) : adding.amount != null && adding.litres > 0 ? (adding.amount / adding.litres).toFixed(2) : undefined,
          }}
          header={<DriverFillHeader fill={adding} fluid={fluid} onOpenPhoto={(fill, which) => setViewing({ fill, which })} />}
          onSave={async (log) => {
            if (busy) return false;
            setBusy(true);
            try {
              await driverAdBlueApi.add(adding.id, {
                date: log.date, odometer: log.odometer, litres: log.litres, pricePerLitre: log.pricePerLitre,
                totalCost: log.totalCost, supplier: log.fillingLocation ?? null,
              });
              setAdding(null);
              showSuccess("Added to AdBlue History.");
              load();
              onChanged();
              return true;
            } catch (err) {
              showError(err instanceof Error ? err.message : "Could not add the fill.");
              return false;
            } finally {
              setBusy(false);
            }
          }}
        />
      )}

      {adding && addingTruck && !blue && (
        <FuelLogFormDialog
          open
          onClose={() => setAdding(null)}
          truck={addingTruck}
          title="Add Driver's Fill"
          saveLabel={busy ? "Adding…" : "Add to Fuel History"}
          initial={{ date: sentDay(adding.sentAt), odometer: String(adding.odometer), litres: String(adding.litres), totalCost: adding.amount != null ? String(adding.amount) : undefined, costPerLitre: adding.rate != null ? adding.rate.toFixed(2) : undefined }}
          header={<DriverFillHeader fill={adding} fluid={fluid} onOpenPhoto={(fill, which) => setViewing({ fill, which })} />}
          onSave={(log) => add(adding, {
            date: log.date,
            odometer: log.odometer,
            litres: log.litres,
            totalCost: log.totalCost,
            fuelStation: log.fuelStation ?? null,
            mileageReason: log.mileageReason,
          })}
        />
      )}

      <FileViewer
        open={viewing != null}
        onClose={() => setViewing(null)}
        url={viewing ? `driver-${blue ? "adblue" : "fuel"}:${viewing.fill.id}:${viewing.which}` : ""}
        title={viewing ? `${PHOTOS.find((p) => p.key === viewing.which)?.label} photo · ${viewing.fill.truckNumber}` : ""}
        kind="image"
        filename={viewing ? `diesel-fill-${viewing.fill.id}-${viewing.which}.jpg` : "photo.jpg"}
        load={() => api.photo(viewing!.fill.id, viewing!.which)}
      />
    </>
  );
}
