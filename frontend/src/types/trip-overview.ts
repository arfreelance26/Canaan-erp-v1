/** GET /exports/trip-overview — backend/trip_overview.py (snake_case, as sent). */
export type TripOverviewChange = { field: string; old: string; new: string };

export type TripOverviewEvent = {
  at: string | null; what: string; who: string; role: string; remark: string;
  changes: TripOverviewChange[]; kind: "edit" | "audit" | "work";
};

export type TripOverviewRepair = {
  status: string; date: string | null; maintenance_type: string; repair_type: string; by: string;
  location: string; invoice_number: string; cost: number; items: { repair_type: string; cost: number }[];
  entered_by: string; entered_at: string | null; rejected: boolean; reject_reason: string; rejected_by: string;
};

export type TripOverviewJourneyTrip = {
  id: number; trip_id: string; category: string; origin: string; destination: string; approx_km: number | null;
  empty_km_before: number | null; truck: string; start_km: number | null; end_km: number | null;
  sheet_km: number | null; has_sheet: boolean;
};

export type TripOverviewPL = {
  mode: string; day: string; hire: number; trip_expense: number; expense_lines: Record<string, number>;
  km: number; km_source: string; sheet_km: number; trip_profit: number | null; diesel_rate: number | null;
  diesel: number | null; cost_per_km: number | null; truck_expenses: number | null;
  split: Record<string, number | null> | null; split_rates: Record<string, number | null> | null;
  final_profit: number | null; result: "Profit" | "Loss" | "Break-even" | null;
  empty_km: number | null; empty_cost: number | null; excluded: boolean;
};

export type TripOverview = {
  trip: { id: number; trip_id: string; status: string; category: string; origin: string; destination: string;
    truck: string; has_closure: boolean; has_sheet: boolean; has_invoice: boolean };
  booking: { created_at: string | null; created_by: string | null; created_role: string | null };
  timeline: TripOverviewEvent[];
  fields: { trip: Record<string, unknown>; closure: Record<string, unknown> | null; sheet: Record<string, unknown> | null };
  names: { driver: string; customer: string; truck: string };
  km: { approx_km: number | null; approx_km_source: string; approx_km_by: string; api_km: number | null;
    /** Export trip: approx / API km are the round trip (× 2). */
    round_trip?: boolean;
    api_minutes: number | null; api_sure: boolean | null; api_warnings: string[]; api_error: string | null;
    difference_km: number | null; difference_pct: number | null };
  sheet_handover: { collected: boolean; collected_at: string | null; collected_by: string | null;
    received: boolean; received_at: string | null; received_by: string | null };
  in_trip: { repair_count: number; status: string; marked_by?: string | null; marked_at?: string | null;
    completed_by?: string | null; completed_at?: string | null; decided_by?: string | null; decided_at?: string | null;
    return_reason?: string | null; repairs: TripOverviewRepair[]; total_cost: number };
  verification: { status: string; rejection_reason: string; decided_by: string | null; decided_at: string | null;
    decisions: { what: string; who: string; role: string; at: string | null }[];
    rejections: { rejected_by: string; rejected_at: string | null; fixes: { what: string; who: string; at: string | null }[];
      then: { what: string; who: string; at: string | null } | null }[];
    audit: { what: string; who: string; at: string | null; remark: string }[]; flagged: boolean };
  invoice: { state: "invoiced" | "waived" | "pending" | "not_required"; invoice_no: string | null;
    invoice_date: string | null; invoice_type: string | null; is_combined: boolean; amount: number | null;
    made_at: string | null; made_by: string | null; waived_reason: string | null; waived_by: string | null;
    waived_at: string | null };
  journey: { head: string; has_return: boolean; trips: TripOverviewJourneyTrip[]; home_km: number | null;
    planned_km: number | null; sheet_km: number | null; no_return_confirmed_by: string | null } | null;
  pl: TripOverviewPL | null;
  truck: { registration: string; make: string; model: string; type: string; tyres: string; branch: string; year: string } | null;
  /** The same route and category over the 6 months before this trip. */
  benchmark: { count: number; since: string; hire?: number | null; trip_expense?: number | null; km?: number | null;
    litres?: number | null; mileage?: number | null; approx_km?: number | null } | null;
  /** The same truck's sheets just before / after this one by odometer. */
  neighbours: { before: TripOverviewNeighbour | null; after: TripOverviewNeighbour | null };
};

export type TripOverviewNeighbour = {
  trip_id: string; origin: string; destination: string; start_km: number; end_km: number; gap_km: number;
};

export type TripOverviewHit = {
  id: number; trip_id: string; booking_reference_no: string; origin: string; destination: string;
  date: string | null; status: string; category: string; truck: string;
};
