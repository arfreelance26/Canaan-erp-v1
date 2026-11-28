import type { CustomerPricing } from "@/types/customer-pricing";
import type { FinalCustomerPricing } from "@/types/final-customer-pricing";

/**
 * A route's prices, matched the same way everywhere (Assign Trip, Verify Trip).
 * Matched by the route's id (customerDestinationId): two routes can share a name
 * (e.g. DINDIGUL 20 FT vs 40 FT) and each has its own price. The name is only a
 * fallback, for legacy entries with no route link, or when no route is known —
 * and then only if exactly one entry has that name, so a shared name never picks
 * the wrong price.
 */
export function matchFinalPricing(
  list: FinalCustomerPricing[],
  routeId: string | null | undefined,
  destLabel: string | null | undefined,
): FinalCustomerPricing | null {
  if (routeId) {
    const byId = list.find((fp) => fp.customerDestinationId === routeId);
    if (byId) return byId;
  }
  if (!destLabel) return null;
  const byLabel = list.filter((fp) => fp.customerDestination === destLabel && (!routeId || !fp.customerDestinationId));
  return byLabel.length === 1 ? byLabel[0] : null;
}

/** The route's price in "Our Customer Pricing" (Active ones only), same matching rule. */
export function matchCustomerPricing(
  list: CustomerPricing[],
  routeId: string | null | undefined,
  destLabel: string | null | undefined,
): CustomerPricing | null {
  const active = list.filter((p) => !p.status || p.status === "ACTIVE");
  if (routeId) {
    const byId = active.find((p) => p.customerDestinationId === routeId);
    if (byId) return byId;
  }
  if (!destLabel) return null;
  const byLabel = active.filter((p) => String(p.customerDestination || "") === destLabel && (!routeId || !p.customerDestinationId));
  return byLabel.length === 1 ? byLabel[0] : null;
}

/** Driver Batta on "Normal" compensation: the branch's % of the hire base, rounded. */
export function battaFromPercent(hireBase: string | number | null | undefined, pct: number | null): number | null {
  if (pct === null || hireBase == null || hireBase === "") return null;
  const hire = typeof hireBase === "number" ? hireBase : parseFloat(hireBase);
  if (isNaN(hire) || hire <= 0) return null;
  return Math.round(hire * (pct / 100));
}

/** A trip's container specification → the cargo type the Default Batta rates use. */
export function toDefaultBattaCargoType(containerSpecification: string): string {
  const map: Record<string, string> = {
    "20 FT CONTAINER": "20FT CONTAINER",
    "40 FT CONTAINER": "40FT CONTAINER",
    "2 X 20 FEET CONTAINERS": "2X20 FEET CONTAINERS",
    "OPEN LOAD CARGO": "OPEN LOAD CARGO",
  };
  return map[containerSpecification] ?? containerSpecification;
}
