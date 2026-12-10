"use client";

import "leaflet/dist/leaflet.css";
import { useEffect, useRef, useState } from "react";
import type { Map as LeafletMap } from "leaflet";
import { RiExternalLinkLine as External, RiMapPin2Line as Pin } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import type { MapPin } from "@/lib/api";
import type { CfsYardKind } from "@/types/cfs-yard";
import { FACILITY_ATTRIBUTION, FACILITY_COLOUR, FACILITY_TILES, facilityPinHtml, googleMapsUrl, keepMapSized } from "./facility-map";

type Props = {
  open: boolean;
  onClose: () => void;
  name: string;
  kind: CfsYardKind;
  pin: MapPin;
  /** The typed address, else what the map calls the spot. */
  place?: string | null;
};

/**
 * Our Facilities → Map (on a card, and Check in the form): one facility's pin on
 * a map inside the app (OpenStreetMap, free). Google Maps only when asked for,
 * from the link at the bottom (directions, Street View).
 */
export function FacilityPinViewer({ open, onClose, name, kind, pin, place }: Props) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const map = useRef<LeafletMap | null>(null);

  // Esc closes this window only, not a form under it.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.body.classList.contains("driver-active")) return;
      e.stopPropagation();
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !box) return;
    let cancelled = false;
    let stopSizing: (() => void) | undefined;
    void import("leaflet").then((mod) => {
      const Lf = (mod as unknown as { default?: typeof import("leaflet") }).default ?? mod;
      if (cancelled || map.current) return;
      const m = Lf.map(box, { zoomControl: true, attributionControl: true }).setView([pin.lat, pin.lon], 16);
      Lf.tileLayer(FACILITY_TILES, { maxZoom: 19, attribution: FACILITY_ATTRIBUTION }).addTo(m);
      const icon = Lf.divIcon({ className: "", html: facilityPinHtml(FACILITY_COLOUR[kind]), iconSize: [30, 30], iconAnchor: [15, 30] });
      Lf.marker([pin.lat, pin.lon], { icon, title: name, keyboard: false }).addTo(m);
      map.current = m;
      stopSizing = keepMapSized(m, box);
    });
    return () => {
      cancelled = true;
      stopSizing?.();
      map.current?.remove();
      map.current = null;
    };
  }, [open, box, pin.lat, pin.lon, kind, name]);

  return (
    <Dialog open={open} onClose={onClose} title={name} className="sm:max-w-3xl">
      <div className="flex flex-col gap-3">
        <div className="overflow-hidden rounded-xl border border-separator-border">
          <div ref={setBox} className="h-[55vh] min-h-[300px] w-full bg-fill-1" />
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Pin className="mt-0.5 h-4 w-4 shrink-0" style={{ color: FACILITY_COLOUR[kind] }} />
            <div className="min-w-0">
              {place && <p className="text-body-regular text-text-primary [overflow-wrap:anywhere]">{place}</p>}
              <p className="text-caption-1-regular text-text-tertiary tabular-nums">{pin.lat.toFixed(5)}, {pin.lon.toFixed(5)}</p>
            </div>
          </div>
          <a
            href={googleMapsUrl(pin)}
            target="_blank"
            rel="noopener noreferrer"
            className="flex shrink-0 items-center gap-1.5 rounded-lg border border-separator-border px-3 py-2 text-caption-1-semibold text-text-secondary transition-colors hover:bg-fill-2 hover:text-text-primary"
          >
            Open in Google Maps <External className="h-3.5 w-3.5" />
          </a>
        </div>
      </div>
    </Dialog>
  );
}
