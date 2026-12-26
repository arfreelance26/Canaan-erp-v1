// Driver batta helpers shared by the Booking Sheet and Close Trip forms
// (same calculation as TripFormDialog).

/** Driver batta = hire amount × branch's halt-day percentage. */
export function calcCompensation(hireAmount: string | null | undefined, pct: number | null): string {
  if (pct === null || !hireAmount) return "";
  const hire = parseFloat(hireAmount);
  if (isNaN(hire) || hire <= 0) return "";
  return String(Math.round(hire * (pct / 100)));
}

/** Default Batta Management keys its cells as "20FT CONTAINER" (no space) while
 *  the trip stores the spaced form: map one to the other. */
export function toDefaultBattaCargoType(containerSpecification: string): string {
  const map: Record<string, string> = {
    "20 FT CONTAINER": "20FT CONTAINER",
    "40 FT CONTAINER": "40FT CONTAINER",
    "2 X 20 FEET CONTAINERS": "2X20 FEET CONTAINERS",
    "OPEN LOAD CARGO": "OPEN LOAD CARGO",
  };
  return map[containerSpecification] ?? containerSpecification;
}
