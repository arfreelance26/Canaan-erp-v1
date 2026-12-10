"use client";

import "leaflet/dist/leaflet.css";
import { useEffect, useRef, useState } from "react";
import type { LayerGroup, Map as LeafletMap } from "leaflet";
import type { CfsYardEntry } from "@/types/cfs-yard";
import {
  FACILITY_ATTRIBUTION, FACILITY_COLOUR, FACILITY_START, FACILITY_TILES,
  escapeHtml, facilityPinHtml, googleMapsUrl, keepMapSized,
} from "./facility-map";

type Props = {
  /** The tab's entries; only the pinned ones are drawn. */
  entries: CfsYardEntry[];
};

/**
 * Our Facilities → Map view: every pinned CFS / yard of the tab on one map, each
 * with a popup (name, address, Open in Google Maps). OpenStreetMap tiles.
 */
export function FacilityMapView({ entries }: Props) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const map = useRef<LeafletMap | null>(null);
  const layer = useRef<LayerGroup | null>(null);
  const L = useRef<typeof import("leaflet") | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!box) return;
    let cancelled = false;
    let stopSizing: (() => void) | undefined;
    void import("leaflet").then((mod) => {
      const Lf = (mod as unknown as { default?: typeof import("leaflet") }).default ?? mod;
      if (cancelled || map.current) return;
      L.current = Lf;
      const m = Lf.map(box, { zoomControl: true, attributionControl: true }).setView(FACILITY_START, 12);
      Lf.tileLayer(FACILITY_TILES, { maxZoom: 19, attribution: FACILITY_ATTRIBUTION }).addTo(m);
      layer.current = Lf.layerGroup().addTo(m);
      map.current = m;
      setReady(true);
      stopSizing = keepMapSized(m, box);
    });
    return () => {
      cancelled = true;
      stopSizing?.();
      map.current?.remove();
      map.current = null;
      layer.current = null;
      setReady(false);
    };
  }, [box]);

  // Redraw the pins whenever the list changes, and fit the map around them.
  useEffect(() => {
    const m = map.current, Lf = L.current, g = layer.current;
    if (!m || !Lf || !g) return;
    g.clearLayers();
    const pinned = entries.filter((e) => e.lat != null && e.lon != null);
    pinned.forEach((e) => {
      const p = { lat: e.lat as number, lon: e.lon as number };
      const icon = Lf.divIcon({ className: "", html: facilityPinHtml(FACILITY_COLOUR[e.kind]), iconSize: [30, 30], iconAnchor: [15, 30], popupAnchor: [0, -28] });
      const popup =
        `<div style="min-width:180px;max-width:260px">` +
        `<p style="margin:0;font-weight:600">${escapeHtml(e.name)}</p>` +
        (e.address ? `<p style="margin:4px 0 0;color:#555;white-space:pre-line">${escapeHtml(e.address)}</p>` : "") +
        `<a href="${googleMapsUrl(p)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin-top:6px;font-weight:600">Open in Google Maps ↗</a>` +
        `</div>`;
      Lf.marker([p.lat, p.lon], { icon, title: e.name }).bindPopup(popup).addTo(g);
    });
    if (pinned.length > 1) m.fitBounds(pinned.map((e) => [e.lat as number, e.lon as number] as [number, number]), { padding: [40, 40], maxZoom: 15 });
    else if (pinned.length === 1) m.setView([pinned[0].lat as number, pinned[0].lon as number], 15);
  }, [entries, ready]);

  const missing = entries.filter((e) => e.lat == null || e.lon == null);

  return (
    <div className="flex flex-col gap-2">
      <div className="relative overflow-hidden rounded-xl border border-separator-border">
        <div ref={setBox} className="h-[60vh] min-h-[340px] w-full bg-fill-1" />
      </div>
      {missing.length > 0 && (
        <p className="text-caption-1-regular text-text-tertiary">
          {missing.length} of {entries.length} not on the map yet (no pin): {missing.slice(0, 5).map((e) => e.name).join(", ")}
          {missing.length > 5 ? ` and ${missing.length - 5} more` : ""}. Open one with Edit to pin it.
        </p>
      )}
    </div>
  );
}
