/** FUEL: a fuel station (2026-12-20) - the fuel logs' Fuel Station list, never a trip place. */
export type CfsYardKind = "CFS" | "YARD" | "FUEL";

/** "CFS", "Yard", "Fuel Station". */
export const facilityNoun = (kind: CfsYardKind): string =>
  kind === "CFS" ? "CFS" : kind === "YARD" ? "Yard" : "Fuel Station";
/** "CFS", "yards", "fuel stations". */
export const facilityPlural = (kind: CfsYardKind): string =>
  kind === "CFS" ? "CFS" : kind === "YARD" ? "yards" : "fuel stations";

export type CfsYardEntry = {
  id: string;
  kind: CfsYardKind;
  name: string;
  /** Optional street address (Our Facilities). */
  address: string | null;
  /** Optional 6-digit PIN code: found by PIN in the place boxes. */
  pincode: string | null;
  /** Optional map pin (both or neither). */
  lat: number | null;
  lon: number | null;
  /** What the map calls the pinned spot, saved with the pin (null: no pin, or no name yet). */
  pinLabel: string | null;
  version: number;
  /** A fuel station typed in a fuel log: "Added from a fuel log by X" (Admin can tidy it). */
  addedFrom: string | null;
};
