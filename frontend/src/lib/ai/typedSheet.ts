import type { AiSheet, AiSheetKey } from "@/types/ai-fill";

/** The assistant's names (backend/ai_chat/tools.py) for the sheet's boxes, with their labels. */
const BOXES: [string, AiSheetKey, string][] = [
  ["start_km", "startKm", "Start KM"],
  ["end_km", "endKm", "End KM"],
  ["port_pass_expense", "portPassExpense", "Port Pass"],
  ["weight_sheet_expense", "weightSheetExpense", "Weight Sheet"],
  ["mamol_expense", "mamolExpense", "Mamol"],
  ["claimable_mamol_expense", "claimableMamolExpense", "Claimable Mamol"],
  ["traffic_rto_expense", "trafficRtoExpense", "Traffic, RTO / Police"],
  ["lift_on_off_expense", "liftOnOffExpense", "Lift On / Off"],
  ["crane_operator_expense", "craneOperatorExpense", "Crane Operator"],
  ["parking_expense", "parkingExpense", "Parking"],
  ["other_expenses", "otherExpenses", "Other expenses (food, stay, personal)"],
  ["toll_charges", "tollCharges", "Toll"],
];

const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 10_000_000 ? v : null);
const plain = (v: number | null) => (v === null ? "" : String(Math.round(v * 100) / 100));
const text = (v: unknown, most: number) => (typeof v === "string" ? v.trim().slice(0, most) : "");

/**
 * Trip sheet figures given in the chat, in the shape a photo's reading has, so
 * the sheet offers them on the same review list. null when no figure was given.
 */
export function typedSheet(args: Record<string, unknown>): AiSheet | null {
  const start = number(args.start_km);
  const end = number(args.end_km);
  const kmWrong = start !== null && end !== null && end <= start;
  const fields = BOXES.flatMap(([name, key, label]) => {
    const value = number(args[name]);
    if (value === null) return [];
    const wrong = kmWrong && (key === "startKm" || key === "endKm");
    return [{ key, label, value: plain(value), said: null, sure: !wrong, note: wrong ? "End KM isn't more than Start KM." : null }];
  });
  const diesel = (Array.isArray(args.diesel) ? args.diesel : []).slice(0, 10).flatMap((d: Record<string, unknown> | null) => {
    const litres = number(d?.litres);
    let rate = number(d?.rate);
    let amount = number(d?.amount);
    if (litres === null && amount === null) return [];
    const off = litres && rate && amount && Math.abs(litres * rate - amount) > 5;
    if (litres && rate && amount === null) amount = litres * rate;
    if (litres && amount && rate === null) rate = amount / litres;
    const date = text(d?.date, 10);
    return [{
      date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "", odometer: plain(number(d?.odometer)), litres: plain(litres), costPerLitre: plain(rate),
      totalCost: plain(amount), fuelStation: text(d?.station, 100), driverFillId: null, sure: !!litres && !off,
      note: !litres ? "No litres, so it can't be saved as a fill." : off ? `${plain(litres)} L x ₹${plain(rate)} isn't ₹${plain(amount)}.` : null,
    }];
  });
  const remarks = text(args.remarks, 500) || null;
  if (!fields.length && !diesel.length && !remarks) return null;
  return { pictures: 0, papersLeft: 0, sameTrip: [], wrongTrip: false, notSureOfTrip: false, fields, diesel, otherLines: [], total: null, remarks, unclear: [], documents: [] };
}
