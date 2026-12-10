export type FuelLog = {
  id: string;
  truckId: string;
  date: string;
  odometer: string;
  litres: string;
  pricePerLitre: string;
  totalCost: string;
  distance: string;
  mileage: string;
  fuelStation: string | null;
  loggedBy: string | null;
  createdAt: string | null;
  enteredByName: string | null;
  source: string | null;
  version?: number;
  /** Mileage check (backend fuel_check.py): "check" (over 5% worse than the
   *  truck's normal), "alert" (over 15% worse, or a likely typo), "better"
   *  (over 15% better: a partial or missed fill?), or null. */
  mileageFlag?: "check" | "alert" | "better" | null;
  mileagePct?: number | null;
  mileageNormal?: number | null;
  /** Why it was saved anyway - sent with a new / edited fill, shown on Fuel History. */
  mileageReason?: string | null;
  mileageFlagBy?: string | null;
};

export type FuelStats = {
  totalDistance: string;
  totalFuel: string;
  averageMileage: string;
  lastMileage: string;
  bestMileage: string;
  worstMileage: string;
  trendPercentage: string;
  costPerKm: string;
};
