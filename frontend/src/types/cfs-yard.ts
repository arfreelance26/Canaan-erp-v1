export type CfsYardKind = "CFS" | "YARD";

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
};
