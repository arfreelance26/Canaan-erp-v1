"use client";

import { useEffect, useState, type FormEvent } from "react";
import dynamic from "next/dynamic";
import {
  RiLoader4Line as Loader2, RiMapPin2Line as MapPinIcon, RiMap2Line as MapIcon,
  RiCloseLine as X,
} from "@remixicon/react";
import { facilityNoun, type CfsYardEntry } from "@/types/cfs-yard";
import { cfsYardApi, type MapPin } from "@/lib/api";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import { showError, showSuccess } from "@/lib/feedback";
import { cn } from "@/lib/utils";

const FacilityPinViewer = dynamic(() => import("./FacilityPinViewer").then((m) => m.FacilityPinViewer), { ssr: false });
const FacilityPinPicker = dynamic(() => import("./FacilityPinPicker").then((m) => m.FacilityPinPicker), { ssr: false });

type Props = {
  open: boolean;
  kind: CfsYardEntry["kind"];
  /** The entry being edited; null = adding a new one. */
  entry: CfsYardEntry | null;
  onClose: () => void;
  onSaved: () => void;
};

const samePin = (a: MapPin | null, b: MapPin | null) =>
  a === b || (a != null && b != null && a.lat === b.lat && a.lon === b.lon);

/**
 * Our Facilities → Add New / Edit: a CFS or yard's name, address and optional
 * map pin in a form window. Who may open it for Edit is decided by the page
 * (Admin, or a manager holding an approved edit request); the backend checks
 * again on save.
 */
export function FacilityFormDialog({ open, kind, entry, onClose, onSaved }: Props) {
  const noun = facilityNoun(kind);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [pincode, setPincode] = useState("");
  const [pin, setPin] = useState<MapPin | null>(null);
  const [pinLabel, setPinLabel] = useState<string | null>(null);   // what the map calls the pinned spot
  const [picking, setPicking] = useState(false);
  const [checking, setChecking] = useState(false);   // Check: the pin on the in-app map
  const [naming, setNaming] = useState(false);   // looking up the pinned spot's name
  const [saving, setSaving] = useState(false);

  const savedPin: MapPin | null = entry?.lat != null && entry.lon != null ? { lat: entry.lat, lon: entry.lon } : null;

  useEffect(() => {
    if (!open) return;
    setName(entry?.name ?? "");
    setAddress(entry?.address ?? "");
    setPincode(entry?.pincode ?? "");
    setPin(entry?.lat != null && entry.lon != null ? { lat: entry.lat, lon: entry.lon } : null);
    setPinLabel(entry?.pinLabel ?? null);
    setPicking(false);
    setChecking(false);
    setSaving(false);
  }, [open, entry]);

  const unchanged = entry != null && name.trim() === entry.name && address.trim() === (entry.address ?? "")
    && pincode.trim() === (entry.pincode ?? "") && samePin(pin, savedPin);
  const badPincode = pincode.trim() !== "" && !/^\d{6}$/.test(pincode.trim());

  // "Use this pin": keep it, show what the map calls the spot (the server saves the
  // same name with the pin), and put it in an empty Address box.
  function confirmPin(p: MapPin) {
    setPin(p);
    setPinLabel(null);
    setPicking(false);
    setNaming(true);
    cfsYardApi.placeName(p)
      .then((r) => {
        setPinLabel(r.name || null);
        if (r.name) setAddress((cur) => (cur.trim() ? cur : r.name));
      })
      .catch(() => {})
      .finally(() => setNaming(false));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const n = name.trim();
    if (!n || saving || unchanged) return;
    if (badPincode) { showError("PIN code is 6 digits, e.g. 628101."); return; }
    setSaving(true);
    try {
      if (entry) {
        await cfsYardApi.update(entry.id, n, entry.version, address.trim(), samePin(pin, savedPin) ? undefined : pin, pincode.trim());
        showSuccess(`${noun} "${n}" saved.`);
      } else {
        await cfsYardApi.create(kind, n, address.trim(), pin, pincode.trim());
        showSuccess(`${noun} "${n}" added.`);
      }
      onSaved();
      onClose();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : `Could not save this ${noun}.`);
      setSaving(false);
    }
  }

  return (
    <>
      <Dialog open={open} onClose={onClose} title={entry ? `Edit ${noun}` : `Add New ${noun}`} className="sm:max-w-lg">
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <Field label={`${noun} Name`} required>
            <input
              type="text"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={200}
              className={inputClass}
              placeholder={kind === "CFS" ? "e.g. Hari & Co. – CFS" : kind === "YARD" ? "e.g. Harbour Container Yard" : "e.g. Bharat Petroleum – Tuticorin Bypass"}
            />
          </Field>
          <Field label="Address">
            <textarea
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              rows={3}
              maxLength={500}
              className={cn(inputClass, "h-auto resize-none py-2")}
              placeholder={naming ? "Looking up the pinned spot…" : "Street, area, city (optional)"}
            />
          </Field>
          <Field label="PIN Code">
            <input
              type="text"
              inputMode="numeric"
              value={pincode}
              onChange={(e) => setPincode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              className={cn(inputClass, badPincode && "border-danger-border-strong")}
              placeholder="e.g. 628101 (optional)"
            />
            <p className="mt-1 text-xs text-text-tertiary">Typing this PIN in a place box (Assign Trip, Our Customers) finds this {noun}.</p>
          </Field>
          <Field label="Location on map" group>
            {pin ? (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-success-border bg-success-surface px-3 py-2.5">
                <MapPinIcon className="h-4 w-4 shrink-0 self-start mt-0.5 text-success-text" />
                <span className="min-w-0 flex-1">
                  <span className="block text-body-medium text-success-text [overflow-wrap:anywhere]">
                    {naming ? (
                      <span className="inline-flex items-center gap-1.5"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Finding the place…</span>
                    ) : (pinLabel ?? "Pinned")}
                  </span>
                  <span className="block text-caption-1-regular text-text-tertiary tabular-nums">{pin.lat.toFixed(5)}, {pin.lon.toFixed(5)}</span>
                </span>
                <span className="ml-auto flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setChecking(true)}
                    className="flex items-center gap-1 rounded-lg px-2 py-1 text-caption-1-semibold text-accent-text hover:bg-fill-2"
                  >
                    <MapIcon className="h-3.5 w-3.5" /> Check
                  </button>
                  <button type="button" onClick={() => setPicking(true)} className="rounded-lg border border-separator-border bg-background-primary-default px-2.5 py-1 text-caption-1-semibold text-text-secondary hover:bg-fill-3">
                    Move
                  </button>
                  <button type="button" onClick={() => { setPin(null); setPinLabel(null); }} aria-label="Remove the pin" title="Remove the pin" className="rounded-lg p-1 text-text-tertiary hover:bg-fill-3 hover:text-danger-text">
                    <X className="h-4 w-4" />
                  </button>
                </span>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setPicking(true)}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border-button-default px-3 py-2.5 text-body-medium text-text-secondary transition-colors hover:border-accent-border hover:text-accent-text"
              >
                <MapIcon className="h-4 w-4" /> Pick on map (optional)
              </button>
            )}
            <span className="mt-1 block text-xs text-text-tertiary">
              With a pin, trips between two pinned CFS / yards get their km worked out automatically.
            </span>
          </Field>

          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!name.trim() || saving || unchanged}
              className="btn-interactive flex items-center gap-1.5 rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-accent-solid-hover disabled:opacity-50"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {entry ? "Save Changes" : `Add ${noun}`}
            </button>
          </div>
        </form>
      </Dialog>
      {checking && pin && (
        <FacilityPinViewer
          open
          onClose={() => setChecking(false)}
          name={name.trim() || `New ${noun}`}
          kind={kind}
          pin={pin}
          place={address.trim() || pinLabel}
        />
      )}
      {picking && (
        <FacilityPinPicker
          open
          onClose={() => setPicking(false)}
          initial={pin}
          name={name.trim()}
          onConfirm={confirmPin}
        />
      )}
    </>
  );
}
