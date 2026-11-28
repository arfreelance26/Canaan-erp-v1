/** "Not Uploaded" = no expiry date entered for the document. It is a gap to
 * fill, not an expiry, so it's counted on its own and never as "Expired".
 * "Not Applicable" = Admin marked it: this truck doesn't need the document
 * (e.g. no National Permit). Never a warning, never "No Cost". */
export type ComplianceStatus = "Valid" | "Expiring Soon" | "Expired" | "Not Uploaded" | "Not Applicable";

export type ComplianceField =
  | "fc"
  | "nationalPermit"
  | "localPermit"
  | "pollution"
  | "roadTax"
  | "insurance"
  | "rc"
  | "default";

const WARNING_DAYS: Record<ComplianceField, number> = {
  fc:            30,   // FC: 1 month
  nationalPermit: 10,
  localPermit:   10,
  pollution:      7,   // PUC: 7 days
  roadTax:       10,
  insurance:      7,
  rc:            30,
  default:       30,
};

/** Each document's key on the server (compliance_records.DOCS), by its
 *  ComplianceField or its Truck date field. */
const DOC_KEY: Record<string, string> = {
  rc: "rc", fc: "fc", roadTax: "road_tax", insurance: "insurance", nationalPermit: "national_permit",
  localPermit: "local_permit", pollution: "pollution_cert",
  rcValidityDate: "rc", fcExpiryDate: "fc", roadTaxDate: "road_tax", insuranceExpiryDate: "insurance",
  nationalPermitDate: "national_permit", localPermitDate: "local_permit", pollutionCertificateDate: "pollution_cert",
};

type WithMarks = { docsNotApplicable?: Record<string, { reason: string; by: string; at: string }> } | null | undefined;

/** Admin's Not Applicable mark on this truck's document (who, when, why), or null.
 *  doc: a ComplianceField ("nationalPermit"), a date field ("nationalPermitDate") or a key ("national_permit"). */
export function notApplicableMark(truck: WithMarks, doc: string) {
  return truck?.docsNotApplicable?.[DOC_KEY[doc] ?? doc] ?? null;
}

export function isNotApplicable(truck: WithMarks, doc: string): boolean {
  return !!notApplicableMark(truck, doc);
}

/** The grey "Not Applicable" chip, the same everywhere. */
export const NOT_APPLICABLE_TAG = "bg-fill-2 text-text-tertiary";

/** "No Cost": the document is uploaded (has an expiry date) but its cost is
 * empty or 0 — it then counts as ₹0 in Profitability and the Running Cost
 * Calculator. Separate from the status: a document can be Valid and No Cost.
 * Never for a document marked Not Applicable (na). */
export function isMissingCost(date: string | null | undefined, cost: string | number | null | undefined, na = false): boolean {
  return !na && !!date && !(Number(cost) > 0);
}

/** The blue "No Cost" tag, the same everywhere. */
export const NO_COST_TAG = "bg-accent-surface text-accent-text";

export function getComplianceStatus(date: string, field: ComplianceField = "default", na = false): ComplianceStatus {
  if (na) return "Not Applicable";
  if (!date) return "Not Uploaded";

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const expiry = new Date(date);
  expiry.setHours(0, 0, 0, 0);

  const diffDays = (expiry.getTime() - today.getTime()) / (1000 * 60 * 60 * 24);
  const warnDays = WARNING_DAYS[field] ?? WARNING_DAYS.default;

  if (diffDays < 0) return "Expired";
  if (diffDays <= warnDays) return "Expiring Soon";
  return "Valid";
}

/** The document filter's order on Compliance & Renewals: what needs doing first.
 *  Expired, then Not Uploaded, then Expiring Soon, then Valid, then Not
 *  Applicable (backend finance_report.COMPLIANCE_URGENCY — the report sorts the same way). */
export const COMPLIANCE_URGENCY: ComplianceStatus[] = ["Expired", "Not Uploaded", "Expiring Soon", "Valid", "Not Applicable"];

/** Most urgent first for one document: by COMPLIANCE_URGENCY, then the
 *  earliest expiry (most overdue / soonest due); Not Uploaded by registration. */
export function compareByUrgency(
  a: { date: string; reg: string; na?: boolean }, b: { date: string; reg: string; na?: boolean }, field: ComplianceField,
): number {
  const rank = (x: { date: string; na?: boolean }) => COMPLIANCE_URGENCY.indexOf(getComplianceStatus(x.date, field, x.na));
  return rank(a) - rank(b)
    || (a.date && b.date ? a.date.localeCompare(b.date) : 0)
    || a.reg.localeCompare(b.reg);
}
