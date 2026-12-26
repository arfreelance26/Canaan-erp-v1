/**
 * The ERP's rules for an invoice: which type a trip gets, which charges go on it
 * and at what amount. One place, used by Generate Invoice, the combined invoice
 * and the assistant (lib/ai/erpAgent.ts), so all three say the same.
 */
import { HALT_EXPENSE, haltBilledOn, haltPayFromClosure } from "@/lib/halt-pay";
import type { InvoiceType, ServiceLine } from "@/components/trips/GenerateInvoiceDialog";
import type { Customer } from "@/types/customer";
import type { SacCode } from "@/types/sac-code";
import type { Trip } from "@/types/trip";
import type { TripClosureData } from "@/types/trip-closure";
import type { TripSheetData } from "@/types/trip-sheet";

/** Canaan itself: who a "SELF/CGI" trip is billed to. */
export const OWN_BILL_TO = "Canaan Global International, Puthukottai, Tuticorin, Tamil Nadu, India.";
export const OWN_GSTIN = "33AAJFC9781F1Z8";

const amount = (v: unknown) => parseFloat(String(v ?? "")) || 0;
const rupees = (v: number) => `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

export const billedToSelf = (trip: Trip | null | undefined) => trip?.billTo === "SELF/CGI";

/** The type a new invoice starts with, and why. */
export function invoiceTypeFor(trip: Trip | null | undefined, customer: Customer | undefined): { type: InvoiceType; why: string } {
  if (billedToSelf(trip)) return { type: "Transport Memo", why: "this trip is billed to Canaan Global International itself" };
  const name = customer?.name ?? trip?.customCustomerName ?? "the customer";
  if (customer?.isGta === "Yes") return { type: "Bill of Supply", why: `${name} is a registered GTA, so no GST is charged` };
  return { type: "Tax Invoice", why: `${name} isn't a GTA, so 18% GST is charged` };
}

/** Half a rupee rounds down: 46,020.60 → 46,021 and 46,020.50 → 46,020. Paise are settled first. */
export function roundGrandTotal(x: number): number {
  return Math.ceil(Math.round(x * 100) / 100 - 0.5);
}

/** Each expense heading of SAC Code Management → the trip sheet's field with its amount. */
export const EXPENSE_TO_SHEET_FIELD: Partial<Record<string, keyof TripSheetData>> = {
  "Hire Amount":                   "hireAmount",
  "Lift On / Off":                 "liftOnOffExpense",
  "Weight Sheet Expense":          "weightSheetExpense",
  // Party (customer-caused) halt only: the company's own halt is our expense,
  // not something to bill the customer for.
  "Halt Pay":                      "partyHaltPay",
  "Port Pass Expense":             "portPassExpense",
  "Mamol Expense":                 "mamolExpense",
  "Claimable Mamol Expense":       "claimableMamolExpense",
  "Crane Operator":                "craneOperatorExpense",
  "Parking":                       "parkingExpense",
  "Toll Charges":                  "tollCharges",
  "Other Expenses (Additional)":   "otherExpenses",
};
const HIRE = "Hire Amount";

/** The amount a SAC code brings with it, "" when there is none. */
export function getLinkedExpenseValue(linkedExpense: string | undefined, sheet: TripSheetData | undefined): string {
  const field = linkedExpense ? EXPENSE_TO_SHEET_FIELD[linkedExpense] : undefined;
  const value = field && sheet ? sheet[field] : "";
  return typeof value === "string" ? value : "";
}

/**
 * The sheet with the trip's hire as it is now. The booking's hire is the true one
 * (it can still be changed while verifying); the sheet's copy only fills in when
 * the booking has none. Same rule as Verify Trip.
 */
export function withLiveHire(trip: Trip | null | undefined, sheet: TripSheetData | undefined): TripSheetData | undefined {
  return sheet && amount(trip?.transportHireAmount) > 0 ? { ...sheet, hireAmount: String(trip!.transportHireAmount) } : sheet;
}

/** Changes when any amount an invoice is filled with does. */
export function chargesKey(sheet: TripSheetData | undefined): string {
  return Object.values(EXPENSE_TO_SHEET_FIELD).map((f) => amount(f && sheet?.[f])).join("_");
}

/** One charge on the invoice, from its SAC code. */
export function lineFor(sac: SacCode, rate: string): ServiceLine {
  return {
    descriptionOfService: sac.description, sacCode: sac.code, sacId: String(sac.id),
    gstRate: amount(sac.gstRate) > 0 ? sac.gstRate : "", quantity: "1", rate: amount(rate) > 0 ? rate : "",
  };
}

/** The charges SAC Code Management adds by itself for this type. Hire always; the others only when the trip has them. */
export function linesFor(type: InvoiceType, sacCodes: SacCode[], sheet: TripSheetData | undefined): ServiceLine[] {
  return sacCodes
    .filter((sc) => sc.autoPopulateInvoiceType === type)
    .map((sc) => ({ hire: sc.linkedExpense === HIRE, line: lineFor(sc, getLinkedExpenseValue(sc.linkedExpense, sheet)) }))
    .filter(({ hire, line }) => hire || line.rate)
    .map(({ line }) => line);
}

/** What the ERP chose to bill besides the preset charges (aiFillApi.pickServices), and the trip's costs it left off. */
export type ServicePicks = {
  services: { sacId: string; description: string; amount: string; why: string }[];
  notBilled: { name: string; amount: number }[];
};

export const isBlankService = (s: ServiceLine): boolean =>
  !s.descriptionOfService.trim() && !s.sacCode.trim() && !s.gstRate.trim() && !s.quantity.trim() && !s.rate.trim();

const sameService = (line: ServiceLine, pick: { sacId: string; description: string }) =>
  line.sacId === pick.sacId && line.descriptionOfService === pick.description;

/** Why a line is on the invoice, when it was chosen for this trip. */
export const whyPicked = (line: ServiceLine, picks: ServicePicks | null) => picks?.services.find((p) => sameService(line, p))?.why;

export const withoutPicks = (lines: ServiceLine[], picks: ServicePicks) => lines.filter((l) => !picks.services.some((p) => sameService(l, p)));

/** The lines with the chosen services added, except what is on them already. Only a Tax Invoice carries GST. */
export function withPicks(lines: ServiceLine[], picks: ServicePicks, sacCodes: SacCode[], type: InvoiceType): ServiceLine[] {
  const out = [...lines];
  for (const pick of picks.services) {
    const sac = sacCodes.find((sc) => String(sc.id) === pick.sacId);
    if (!sac || out.some((l) => sameService(l, pick) || (l.sacId === pick.sacId && amount(l.rate) * amount(l.quantity) === amount(pick.amount)))) continue;
    const line = { ...lineFor(sac, pick.amount), descriptionOfService: pick.description, ...(type === "Tax Invoice" ? {} : { gstRate: "" }) };
    const blank = out.findIndex(isBlankService);
    if (blank >= 0) out[blank] = line; else out.push(line);
  }
  return out;
}

/** Before tax, tax, and the grand total as printed. */
export function totalOf(lines: ServiceLine[]): { subtotal: number; gst: number; grand: number } {
  let subtotal = 0, gst = 0;
  for (const l of lines) {
    const base = amount(l.quantity) * amount(l.rate);
    subtotal += base;
    gst += parseFloat((base * (amount(l.gstRate) / 100)).toFixed(2));
  }
  return { subtotal, gst, grand: roundGrandTotal(subtotal + gst) };
}

const HOME_STATE = OWN_GSTIN.slice(0, 2);

/** What a person has to decide or look at before generating: the rules can't. */
export function invoiceChecks({ trip, customer, closure, type, igst, gstNumber, lines, sacCodes }: {
  trip: Trip; customer: Customer | undefined; closure: TripClosureData | undefined;
  type: InvoiceType; igst: boolean; gstNumber: string; lines: ServiceLine[]; sacCodes: SacCode[];
}): string[] {
  const out: string[] = [];
  const gstin = gstNumber.trim();
  if (!billedToSelf(trip)) {
    if (!customer) out.push("The customer isn't in Our Customers, so whether they are a GTA isn't known. Check the invoice type.");
    else if (!customer.isGta) out.push(`${customer.name} isn't marked as GTA or not in Our Customers. Check the invoice type.`);
    if (customer?.customerType === "Transports" && customer.isGta !== "Yes" && type === "Tax Invoice")
      out.push(`${customer.name} is a transporter but isn't marked as a GTA. Check whether this should be a Bill of Supply.`);
  }
  if (type === "Tax Invoice") {
    if (!gstin) out.push("The customer has no GST number.");
    else if (/^\d\d/.test(gstin) && !gstin.startsWith(HOME_STATE) && !igst)
      out.push(`The GST number is from another state (${gstin.slice(0, 2)}). Check whether IGST applies instead of GST.`);
  }
  if (!lines.some((l) => amount(l.rate) > 0)) out.push("No amount yet: the trip has no hire amount.");
  const halt = Math.round(haltPayFromClosure(closure).partyPay * 100) / 100;
  if (halt > 0 && haltBilledOn(lines, sacCodes) <= 0) out.push(`The trip has ${rupees(halt)} party halt that isn't on the invoice.`);
  return out;
}

/** The SAC code that bills party halt on this type of invoice. */
export function haltSacFor(type: InvoiceType, sacCodes: SacCode[]): SacCode | undefined {
  const all = sacCodes.filter((sc) => sc.linkedExpense === HALT_EXPENSE);
  return all.find((sc) => sc.autoPopulateInvoiceType === type) ?? all.find((sc) => !sc.autoPopulateInvoiceType) ?? all[0];
}
