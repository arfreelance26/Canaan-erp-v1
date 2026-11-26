/** Where a trip's Approx KM came from — under the km on the Assign Trip form and the Booking Sheet. */
export function approxKmNote(source: string | null | undefined, by?: string | null): string | null {
  switch (source) {
    case "route": return "Fetched from the Customers table";
    case "recalculated": return "The Approx KM was recalculated for this trip";
    case "facility": return "Measured between the CFS / yard map pins";
    case "typed": return `The Approx KM was typed in by ${by || "someone"} for this trip`;
    default: return null;
  }
}

/** Where a Return Trip's empty run came from. */
export function emptyKmNote(source: string | null | undefined, by?: string | null): string | null {
  switch (source) {
    case "map": return "Measured on the map";
    case "same": return "Picks up where that trip dropped";
    case "typed": return `Typed in by ${by || "someone"} for this trip`;
    case "back": return "Back to base empty after that trip";
    case "direct": return "Straight from that trip\u2019s drop";
    case "via_base": return "Back to base first, then on to this pickup";
    default: return null;
  }
}
