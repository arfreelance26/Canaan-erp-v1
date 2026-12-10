"use client";

import "leaflet/dist/leaflet.css";
import { useEffect, useRef, useState } from "react";
import type { Map as LeafletMap, Marker } from "leaflet";
import { RiSearchLine as Search, RiLoader4Line as Loader2, RiMapPin2Line as Pin } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { customersApi, type MapPin, type PlaceHit } from "@/lib/api";
import { pointFromText } from "@/components/customers/RouteMapPicker";
import { FACILITY_TILES, FACILITY_ATTRIBUTION, FACILITY_START, facilityPinHtml, keepMapSized } from "./facility-map";

type Props = {
  open: boolean;
  onClose: () => void;
  /** The facility's saved pin, if any (the map opens on it). */
  initial: MapPin | null;
  /** The facility's name, shown on the pin and used to start the search. */
  name: string;
  onConfirm: (pin: MapPin) => void;
};

/**
 * Our Facilities → Pick on map: one pin for a CFS or yard — click the map, drag
 * the pin, search a place, or paste a Google Maps link / coordinates.
 * OpenStreetMap tiles (free); Leaflet loads only when this opens.
 */
export function FacilityPinPicker({ open, onClose, initial, name, onConfirm }: Props) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const map = useRef<LeafletMap | null>(null);
  const marker = useRef<Marker | null>(null);
  const L = useRef<typeof import("leaflet") | null>(null);
  const [ready, setReady] = useState(false);
  const [pin, setPin] = useState<MapPin | null>(initial);

  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<PlaceHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchNote, setSearchNote] = useState("");

  // Each opening starts from the saved pin.
  useEffect(() => { if (open) { setPin(initial); setQuery(""); setHits([]); } }, [open, initial]);

  // Esc closes this window only, not the form under it.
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

  // The map: made once its box is on screen (the Dialog draws its contents late).
  useEffect(() => {
    if (!open || !box) return;
    let cancelled = false;
    let stopSizing: (() => void) | undefined;
    void import("leaflet").then((mod) => {
      const Lf = (mod as unknown as { default?: typeof import("leaflet") }).default ?? mod;
      if (cancelled || map.current) return;
      L.current = Lf;
      const m = Lf.map(box, { zoomControl: true, attributionControl: true });
      if (initial) m.setView([initial.lat, initial.lon], 16);
      else m.setView(FACILITY_START, 13);
      Lf.tileLayer(FACILITY_TILES, { maxZoom: 19, attribution: FACILITY_ATTRIBUTION }).addTo(m);
      m.on("click", (e) => setPin({ lat: +e.latlng.lat.toFixed(6), lon: +e.latlng.lng.toFixed(6) }));
      map.current = m;
      setReady(true);
      stopSizing = keepMapSized(m, box);
    });
    return () => {
      cancelled = true;
      stopSizing?.();
      map.current?.remove();
      map.current = null;
      marker.current = null;
      setReady(false);
    };
    // Built once per box; the pin is kept in sync below.
  }, [open, box]);

  // Keep the marker on the pin (draggable).
  useEffect(() => {
    const m = map.current, Lf = L.current;
    if (!m || !Lf) return;
    if (!pin) {
      marker.current?.remove();
      marker.current = null;
      return;
    }
    if (marker.current) {
      marker.current.setLatLng([pin.lat, pin.lon]);
      return;
    }
    const icon = Lf.divIcon({ className: "", html: facilityPinHtml("#2563eb"), iconSize: [30, 30], iconAnchor: [15, 30] });
    const mk = Lf.marker([pin.lat, pin.lon], { icon, draggable: true, autoPan: true, title: name || "Facility" })
      .addTo(m)
      .on("dragend", () => {
        const ll = mk.getLatLng();
        setPin({ lat: +ll.lat.toFixed(6), lon: +ll.lng.toFixed(6) });
      });
    marker.current = mk;
  }, [pin, ready, name]);

  // Search as you type (a pasted link / coordinates goes straight to that spot).
  useEffect(() => {
    setSearchNote("");
    const q = query.trim();
    if (pointFromText(q) || q.length < 3) {
      setHits([]);
      return;
    }
    if (/goo\.gl|maps\.app/i.test(q)) {
      setHits([]);
      setSearchNote("Short Google links can't be read. In Google Maps, right-click the spot, click the numbers at the top to copy them, and paste them here.");
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(() => {
      setSearching(true);
      customersApi.placeSearch(q)
        .then((r) => { if (!cancelled) { setHits(r); if (!r.length) setSearchNote("Nothing found. Try another name, or move the map and click the spot."); } })
        .catch((e) => { if (!cancelled) setSearchNote(e instanceof Error ? e.message : "Search failed."); })
        .finally(() => { if (!cancelled) setSearching(false); });
    }, 500);
    return () => { cancelled = true; window.clearTimeout(t); };
  }, [query]);

  function go(p: MapPin, zoom = 17) {
    setPin({ lat: p.lat, lon: p.lon });
    map.current?.setView([p.lat, p.lon], zoom);
    setQuery("");
    setHits([]);
  }

  const pasted = pointFromText(query);

  return (
    <Dialog open={open} onClose={onClose} title={name ? `Pin ${name} on the map` : "Pin it on the map"} className="sm:max-w-3xl">
      <div className="flex flex-col gap-3">
        <p className="text-caption-1-regular text-text-tertiary">Click the map where the gate is, or drag the pin to move it.</p>

        <div className="relative">
          <div className="flex h-10 items-center gap-2 rounded-full border border-border-button-default bg-background-primary-default px-3.5">
            {searching ? <Loader2 className="h-4 w-4 animate-spin text-text-tertiary" /> : <Search className="h-4 w-4 text-text-tertiary" />}
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (pasted) go(pasted); else if (hits[0]) go(hits[0], 16); } }}
              placeholder="Find a place, or paste a Google Maps link / coordinates"
              aria-label="Find a place"
              className="min-w-0 flex-1 bg-transparent text-body-regular text-text-primary outline-none placeholder:text-text-placeholder"
            />
          </div>
          {(pasted || hits.length > 0 || searchNote) && (
            <div className="mt-1.5 overflow-hidden rounded-xl border border-separator-border bg-background-primary-default shadow-sm">
              {pasted && (
                <button type="button" onClick={() => go(pasted)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-fill-2">
                  <Pin className="h-4 w-4 shrink-0 text-accent-text" />
                  Put the pin at {pasted.lat.toFixed(5)}, {pasted.lon.toFixed(5)}
                </button>
              )}
              {hits.map((h) => (
                <button key={`${h.lat},${h.lon}`} type="button" onClick={() => go(h, 16)} className="flex w-full items-start gap-2 px-3 py-2 text-left text-sm hover:bg-fill-2">
                  <Pin className="mt-0.5 h-4 w-4 shrink-0 text-text-tertiary" />
                  <span className="text-text-primary">{h.label}</span>
                </button>
              ))}
              {searchNote && <p className="px-3 py-2 text-xs text-text-tertiary">{searchNote}</p>}
            </div>
          )}
        </div>

        <div className="relative overflow-hidden rounded-xl border border-separator-border">
          <div ref={setBox} className="h-[50vh] min-h-[300px] w-full bg-fill-1" />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm text-text-secondary tabular-nums">
            {pin ? `${pin.lat.toFixed(5)}, ${pin.lon.toFixed(5)}` : "No pin yet"}
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary hover:bg-fill-2">
              Cancel
            </button>
            <button
              type="button"
              disabled={!pin}
              onClick={() => pin && onConfirm(pin)}
              className="rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              Use this pin
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
