/** GET /exports/journey-overview — backend/journey_overview.py (snake_case, as sent). */
import type { TripOverview, TripOverviewNeighbour } from "./trip-overview";

export type JourneyOverviewLeg = {
  trip_db_id: number; trip_code: string; category: string; customer_name: string; from: string; to: string;
  trip_date: string | null; has_sheet: boolean; empty_km_before: number | null; planned_km: number | null;
  km_source: string | null; km_ignored: { km: number; what: string; why: string } | null;
  km: number | null; hire: number | null; trip_expenses: number | null; trip_profit: number | null;
  diesel: number | null; truck_expenses: number | null; final_profit: number | null;
  sheet_no: string; hire_gross: number | null; commission: number | null;
  expense_lines: { label: string; amount: number }[];
  cost_per_km: number | null; diesel_rate: number | null; flagged: boolean;
};

export type JourneyOverviewGap = {
  from_trip: string; to_trip: string; from_end_km: number; to_start_km: number; km: number; inside: boolean;
  from: string; to: string; diesel: number | null; truck_expenses: number | null; final_profit: number | null;
};

/** Journey Profitability's row for this journey (journey_pl.py), on its day. */
export type JourneyOverviewMoney = {
  mode: string; day: string; head_trip_db_id: number; trip_code: string; is_journey: boolean;
  trip_date: string; end_date: string; truck_id: string; registration_number: string; trips: number;
  legs: JourneyOverviewLeg[];
  closing: { km: number; why: string; from: string; to: string } | null;
  km: number; planned_km: number | null; empty_km: number | null;
  hire: number; trip_expenses: number; trip_profit: number; diesel: number | null; truck_expenses: number | null;
  gaps: JourneyOverviewGap[]; gap_km: number;
  empty_run: { km: number; sheet_km: number; loaded_km: number; diesel: number | null; truck_expenses: number | null;
    final_profit: number | null; legs: { from: string; to: string; km: number; before: string | null }[] } | null;
  final_profit: number | null; profit_per_km: number | null; margin_pct: number | null;
  complete: boolean; excluded_from_totals: boolean; flags: string[];
};

export type JourneyOverview = {
  head: { id: number; trip_id: string; status: string; origin: string; destination: string; is_journey: boolean;
    no_return_confirmed_by: string | null };
  names: { driver: string; customer: string; truck: string };
  drivers: string[];
  customers: string[];
  truck: TripOverview["truck"];
  /** Each trip's own Trip Overview data, in the journey's order. */
  trips: TripOverview[];
  plan: { km: number; legs: { kind: "trip" | "empty"; code: string | null; km: number; why?: string; from?: string; to?: string }[];
    text: string; home_unknown: boolean } | null;
  journey: TripOverview["journey"];
  money: JourneyOverviewMoney | null;
  /** The truck's trip sheets just before / after the journey's sheet. */
  before: TripOverviewNeighbour | null;
  after: TripOverviewNeighbour | null;
};

export type JourneyOverviewHit = {
  id: number; trip_id: string; trips: string[]; route: string[]; date: string | null; status: string; truck: string;
};
