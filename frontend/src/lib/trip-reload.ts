import type { Dispatch, SetStateAction } from "react";
import { tripsApi } from "@/lib/api";
import type { Trip } from "@/types/trip";
import type { TripSheetData } from "@/types/trip-sheet";

/** After a booking or trip sheet save: reload that trip and its sheet into the
 *  page. The server keeps the Driver Batta the same on both (a booking edit
 *  changes the sheet's batta and totals, a sheet edit changes the booking's),
 *  so the page's other copy is out of date until it's reloaded (2026-12-21).
 *  Returns the trip merged with the page's copy, or null if it couldn't load. */
export async function reloadTripAndSheet(
  id: string,
  setTrips: Dispatch<SetStateAction<Trip[]>>,
  setSheets: Dispatch<SetStateAction<Map<string, TripSheetData>>>,
): Promise<Trip | null> {
  const [fresh, sheet] = await Promise.all([
    tripsApi.get(id).catch(() => null),
    tripsApi.getSheet(id).catch(() => null),
  ]);
  if (sheet) setSheets((prev) => new Map(prev).set(id, sheet));
  if (!fresh) return null;
  let merged: Trip = fresh;
  setTrips((prev) => prev.map((t) => {
    if (t.id !== id) return t;
    merged = { ...t, ...fresh };          // keep any list-only fields the page added
    return merged;
  }));
  return merged;
}
