/** Shared bits for the Our Facilities maps (pin picker and Map view). */
import type { Map as LeafletMap } from "leaflet";
import type { MapPin } from "@/lib/api";

export const FACILITY_TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const FACILITY_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';
/** Tuticorin port area: where the maps open with no pins yet. */
export const FACILITY_START: [number, number] = [8.78, 78.15];
/** Fixed pin colours (they sit on the light map in both themes). */
export const FACILITY_COLOUR = { CFS: "#2563eb", YARD: "#9333ea", FUEL: "#d97706" } as const;

/** A teardrop map pin as HTML, for Leaflet's divIcon. */
export function facilityPinHtml(colour: string): string {
  return `<div style="width:30px;height:30px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:${colour};border:3px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.35)"></div>`;
}

/** Opens the spot in Google Maps (directions / sharing with drivers). */
export function googleMapsUrl(pin: MapPin): string {
  return `https://www.google.com/maps/search/?api=1&query=${pin.lat},${pin.lon}`;
}

/** Text safe to put inside a Leaflet popup's HTML. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

/**
 * Keeps a Leaflet map sized to its box. Maps sit in windows that animate in,
 * so a single measure can land too early and leave grey tiles; this measures
 * again whenever the box changes size. Returns a stop function.
 */
export function keepMapSized(map: LeafletMap, box: HTMLElement): () => void {
  const measure = () => map.invalidateSize();
  const timers = [100, 300, 600].map((ms) => window.setTimeout(measure, ms));
  const watcher = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
  watcher?.observe(box);
  return () => {
    timers.forEach((t) => window.clearTimeout(t));
    watcher?.disconnect();
  };
}
