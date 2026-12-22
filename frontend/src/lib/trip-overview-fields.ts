/**
 * Trip Overview Report — the fields each form shows, in the form's own order and
 * groups, keyed by the saved (database) name. Used for the values and for the
 * "field: old → new" change list. Fields not listed here are internal.
 */
export type FieldGroup = { title: string; fields: [key: string, label: string][] };

export const TRIP_FORM_GROUPS: FieldGroup[] = [
  { title: "Vehicle Information", fields: [
    ["vehicle_id", "Assigned Vehicle"], ["driver_id", "Assigned Driver"],
    ["driver_change_remark", "Reason for Driver Change"], ["scheduled_date", "Scheduled Trip Date"],
  ] },
  { title: "Booking Information", fields: [
    ["booking_reference_no", "Booking Reference No"], ["booking_created_date", "Booking Created Date"],
    ["trip_category", "Trip Category"], ["movement_category", "Movement Category"],
  ] },
  { title: "Customer Information", fields: [
    ["customer_id", "Customer Account"], ["custom_customer_name", "Customer (typed)"],
    ["shipper_consignee", "Shipper / Consignee"], ["cha_name", "CHA Name"],
  ] },
  { title: "Cargo Information", fields: [
    ["container_number", "Container Number"], ["container_number_1", "First Container Number"],
    ["container_number_2", "Second Container Number"], ["cargo_reference", "Cargo Reference"],
    ["cargo_classification", "Cargo Classification"], ["container_specification", "Container Specification"],
    ["open_load_hire_type", "Open Load Hire Type"], ["cargo_weight", "Cargo Weight (tons)"],
    ["rate_per_ton", "Rate Per Ton (₹)"],
  ] },
  { title: "Route Information", fields: [
    ["origin_state", "Origin State"], ["origin", "Origin Location"],
    ["destination_state", "Destination State"], ["destination", "Destination Location"],
    ["approx_km", "Approximate KM"], ["approx_trip_distance", "Approx Trip Distance"],
    ["return_of_trip_id", "Return Load of"], ["empty_km_before", "Empty run before this trip (km)"],
    ["no_return_confirmed_by", "No Return Load confirmed by"],
  ] },
  { title: "Shipping Information", fields: [
    ["shipping_line", "Shipping Line"], ["vessel_name", "Vessel Name"],
    ["release_order_reference", "Release Order Reference"],
  ] },
  { title: "Payment & Advances", fields: [
    ["is_billing_applicable", "Is Billing Applicable?"], ["bill_to", "Bill To"], ["payment_type", "Payment Type"],
    ["customer_cash_advance", "Customer Cash Advance (₹)"], ["customer_fuel_advance_amount", "Customer Fuel Advance (₹)"],
    ["customer_fuel_advance_litres", "Customer Fuel Advance (Litres)"],
  ] },
  { title: "Driver Compensation", fields: [
    ["driver_compensation_type", "Driver Compensation Type"], ["is_batta_applicable", "Is Batta Applicable"],
    ["driver_advance_payment_method", "Driver Advance Payment Method"], ["driver_advance", "Driver Advance (₹)"],
    ["driver_advance_amount", "Driver Batta Amount (₹)"], ["initial_disbursed_advance", "Initial Disbursed Advance (₹)"],
  ] },
  { title: "Transport Cost Details", fields: [
    ["transport_hire_amount", "Hire Amount (₹)"], ["transport_commission_amount", "Commission Amount (₹)"],
    ["transport_crossing_amount", "Crossing Amount (₹)"], ["lift_on_amount", "Lift On Amount (₹)"],
    ["lift_on_remarks", "Lift On Remarks"],
  ] },
  { title: "Operational Notes", fields: [
    ["internal_remarks", "Internal Remarks"], ["booking_instructions", "Booking Instructions"],
  ] },
];

export const CLOSE_TRIP_GROUPS: FieldGroup[] = [
  { title: "1. Shipment Information", fields: [
    ["booking_no", "Booking No"], ["container_no", "Container No"], ["release_order_no", "Release Order No"],
    ["container_type", "Container Type"], ["line", "Line"], ["load_type", "Load Type"],
    ["movement_category", "Movement Category"],
  ] },
  { title: "2. Assignment", fields: [
    ["vehicle_id", "Vehicle"], ["driver_id", "Driver"], ["assignment_date", "Date"],
  ] },
  { title: "3. Route", fields: [
    ["from_location", "From"], ["to_location", "To"], ["trip_completed_date", "Trip Completed Date"],
  ] },
  { title: "4. Billing", fields: [
    ["hire_amount", "Hire Amount (₹)"], ["transport_amount", "Transport Amount (₹)"],
    ["billing_amount", "Billing Amount (₹)"], ["advance_amount", "Customer Advance Amount (₹)"],
    ["driver_advance", "Driver Advance (₹)"], ["additional_driver_advance", "Additional Driver Advance (₹)"],
    ["bill_to", "Bill To"],
  ] },
  { title: "5. Halt Information", fields: [
    ["company_halt_days", "Company Halt Days (Driver)"], ["party_halt_days", "Party Halt Days (Customer)"],
    ["company_halt_pay", "Company Halt Pay (₹)"], ["party_halt_pay", "Customer Halt Pay (₹)"],
    ["driver_halt_compensation", "Driver Halt Compensation (₹)"], ["halt_remarks", "Halt Remarks"],
  ] },
  { title: "Closure Remarks", fields: [["closure_remarks", "Remarks"]] },
];

export const TRIP_SHEET_GROUPS: FieldGroup[] = [
  { title: "Trip Details", fields: [
    ["trip_sheet_no", "Trip Sheet No"], ["booking_reference_no", "Booking Reference Number"],
    ["container_number", "Container Number"], ["container_number_1", "Container Number 1"],
    ["container_number_2", "Container Number 2"], ["container_type", "Container Specification"],
    ["line", "Shipping Line"], ["trip_type", "Trip Category"], ["vehicle_id", "Assigned Vehicle"],
    ["driver_id", "Assigned Driver"], ["booking_date", "Booking Date"], ["trip_scheduled_date", "Trip Scheduled Date"],
    ["trip_completed_date", "Trip Completed Date"], ["trip_closed_date", "Trip Closed Date"],
    ["trip_sheet_date", "Date of Trip Sheet Entry"], ["from_location", "From"], ["to_location", "To"],
    ["clearing_agent", "Clearing Agent"],
  ] },
  { title: "Hire & Km", fields: [
    ["hire_amount", "Hire Amount (₹)"], ["start_km", "Start km"], ["end_km", "End km"], ["total_km", "Total km"],
    ["km_variance_remark", "KM Variance Reason"], ["cargo_weight", "Cargo Weight (tons)"],
    ["open_load_hire_type", "Open Load Hire Type"], ["rate_per_ton", "Rate per Ton (₹)"],
  ] },
  { title: "Diesel", fields: [
    ["diesel_litres", "Diesel (Litres)"], ["diesel_rate", "Diesel Rate (₹/L)"], ["diesel_total", "Diesel Total (₹)"],
    ["fuel_cost_approx", "Approx Fuel Cost (₹)"], ["diesel_remarks", "Diesel Remarks"],
  ] },
  { title: "Halt", fields: [
    ["total_halt_days", "Total Halt Days"], ["halt_pay", "Halt Pay (₹)"], ["halt_remarks", "Halt Remarks"],
  ] },
  { title: "Trip Expenses", fields: [
    ["port_pass_expense", "Port Pass Expense (₹)"], ["weight_sheet_expense", "Weight Sheet Expense (₹)"],
    ["mamol_expense", "Mamol Expense (₹)"], ["claimable_mamol_expense", "Claimable Mamol Expense (₹)"],
    ["traffic_rto_expense", "Traffic, RTO / Police Expense (₹)"], ["lift_on_off_expense", "Lift On / Off (₹)"],
    ["crane_operator_expense", "Crane Operator Expense (₹)"], ["parking_expense", "Parking Expenses (₹)"],
    ["puncture_expense", "Puncture Expense (₹)"], ["spare_parts_expense", "Spare Parts Expense (₹)"],
    ["other_expenses", "Other Expenses (₹)"], ["toll_charges", "Toll Charges (₹)"], ["toll_count", "Toll Count"],
  ] },
  { title: "Driver Settlement", fields: [
    ["driver_compensation_type", "Driver Compensation Type"], ["driver_pay", "Driver Batta Amount (₹)"],
    ["driver_advance", "Driver Advance (₹)"], ["driver_advance_amount", "Initial Disbursed Advance (₹)"],
    ["additional_driver_advance", "Additional Driver Advance (₹)"], ["driver_balance", "Driver Balance (₹)"],
  ] },
  { title: "Totals", fields: [
    ["trip_expenses_total", "Trip Expenses Total (₹)"], ["driver_expenses_total", "Driver Expenses Total (₹)"],
    ["total_expense", "Total Expense (₹)"],
  ] },
  { title: "Remarks", fields: [["remarks", "Remarks"]] },
];

const ALL: Record<string, string> = {};
for (const g of [...TRIP_FORM_GROUPS, ...CLOSE_TRIP_GROUPS, ...TRIP_SHEET_GROUPS])
  for (const [k, l] of g.fields) ALL[k] = ALL[k] ?? l;
const EXTRA: Record<string, string> = {
  status: "Status", diesel_entries: "Diesel entries", major_repairs: "Major Repairs (old)",
  km_basis: "Return Load after this one?", payment_mode: "Payment Mode (old)",
  customer_destination_id: "Route", use_custom_route: "Custom route", use_custom_customer: "Custom customer",
  use_yard_cfs: "Yard / CFS", origin_lat: "Origin pin", origin_lon: "Origin pin", destination_lat: "Destination pin",
  destination_lon: "Destination pin", transport_method: "Transport Method",
  driver_received_advance: "Received Advance (driver app, ₹)",
  driver_end_advance: "Advance confirmed at the end (driver app, ₹)",
  driver_halt_days: "Halt Days Count Entered by the driver",
};

/** "approx_km" → "Approximate KM"; unknown names made readable. */
export function fieldLabel(key: string): string {
  return ALL[key] ?? EXTRA[key] ?? key.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}
