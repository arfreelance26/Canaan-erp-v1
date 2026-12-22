import { useEffect } from "react";
import type { Trip } from "@/types/trip";
import type { Truck } from "@/types/truck";
import type { Driver } from "@/types/driver";
import type { Customer } from "@/types/customer";

/** Returns a display string for a trip's container / cargo reference. */
export function containerRef(trip: Trip): string {
  if (trip.containerSpecification === "2 X 20 FEET CONTAINERS") {
    const both = [trip.containerNumber1, trip.containerNumber2].filter(Boolean).join(" / ");
    return both || "—";
  }
  if (trip.containerSpecification === "20 FT CONTAINER" || trip.containerSpecification === "40 FT CONTAINER") {
    return trip.containerNumber || "—";
  }
  if (trip.containerSpecification === "OPEN LOAD CARGO") {
    return trip.cargoReference || "—";
  }
  // No (or an unknown) container type: still show whatever number was saved,
  // so the column never hides one the search can find (TRP-2928, 2026-12-21).
  const any = [trip.containerNumber, trip.containerNumber1, trip.containerNumber2, trip.cargoReference].filter(Boolean);
  return any.length ? [...new Set(any)].join(" / ") : "—";
}

/**
 * Shared trip search predicate used by every trip listing page.
 * Matches trip ID, booking reference, origin/destination, truck registration
 * number, truck internal ID, driver name, container/cargo reference, customer name
 * and invoice number.
 */
// Per keystroke this ran for every trip (1,700) and, for each one, searched
// the truck, driver and customer lists from the start and lower-cased 15
// fields: hundreds of thousands of steps per letter typed. Now each list gets
// an id index once, and each trip's own text is lower-cased once and kept
// (trip objects stay the same between refreshes; see api-cache). Same matches.
const indexes = new WeakMap<object, Map<unknown, unknown>>();
function byId<T>(list: T[] | undefined, id: (item: T) => unknown): Map<unknown, T> | undefined {
  if (!list) return undefined;
  let index = indexes.get(list) as Map<unknown, T> | undefined;
  if (!index) {
    index = new Map();
    for (const item of list) {
      const key = id(item);
      if (!index.has(key)) index.set(key, item); // first match wins, as find() did
    }
    indexes.set(list, index);
  }
  return index;
}

// A trip's own searchable fields, lower-cased, joined by a character nobody
// types, so a match can't run across two fields.
const SEP = "\u0001";
const ownText = new WeakMap<Trip, string>();
function tripText(trip: Trip): string {
  let text = ownText.get(trip);
  if (text === undefined) {
    text = [
      trip.tripId, trip.bookingReferenceNo, trip.origin, trip.destination, trip.vehicleId,
      trip.containerNumber, trip.containerNumber1, trip.containerNumber2, trip.cargoReference,
      // A customer typed on the trip ("Use Custom Input"), or the shipper / consignee.
      trip.customCustomerName, trip.shipperConsignee,
      trip.invoiceNo,
    ].map((v) => (v ?? "").toLowerCase()).join(SEP);
    ownText.set(trip, text);
  }
  return text;
}

export function tripMatchesSearch(trip: Trip, query: string, trucks?: Truck[], drivers?: Driver[], customers?: Customer[]): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  if (!q.includes(SEP) && tripText(trip).includes(q)) return true;
  const truck = byId(trucks, (t) => t.truckId)?.get(trip.vehicleId);
  const driver = byId(drivers, (d) => d.driverId)?.get(trip.driverId);
  const customer = byId(customers, (c) => c.id)?.get(trip.customerId);
  return (
    (truck?.registrationNumber ?? "").toLowerCase().includes(q) ||
    (driver?.name ?? "").toLowerCase().includes(q) ||
    (customer?.name ?? "").toLowerCase().includes(q)
  );
}

/**
 * Syncs a page's local search state with the global Topbar search:
 * reads ?q= from the URL on mount and listens for live "erp:global-search"
 * events dispatched by the Topbar while the page is already open.
 */
export function useGlobalSearchQuery(setQuery: (q: string) => void) {
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("q");
    if (q) setQuery(q);
    const handler = (e: Event) => setQuery((e as CustomEvent<string>).detail ?? "");
    window.addEventListener("erp:global-search", handler);
    return () => window.removeEventListener("erp:global-search", handler);
  }, [setQuery]);
}
