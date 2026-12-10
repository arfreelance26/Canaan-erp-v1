/** One repair in a maintenance record: its own cost, place, who did it and invoice. */
export type RepairLine = {
  repairType: string;
  /** Only when it's under another Maintenance Type than the record's
   *  (Maintenance Hub's additional repairs, 2026-12-09). */
  maintenanceType?: string;
  cost: string;
  maintenanceLocation: string;
  maintenanceByType: "Vendor" | "Individual" | null;
  vendorId: string | null;
  /** Vendor name (snapshot) or the individual's name. */
  maintenanceBy: string;
  invoiceNumber: string;
  /** YYYY-MM-DD, "" when not given. */
  invoiceDate: string;
  /** YYYY-MM-DD the bill reached us (Enter Bill Details), "" when not given. */
  billReceivedDate?: string;
};

export type MaintenanceRecord = {
  id: string;
  truckId: string;
  date: string;               // Maintenance Start Date
  maintenanceEndDate: string;
  odometer: string;
  maintenanceType: string;
  repairType: string;
  compliant: string;          // "Yes" | "No" | ""
  maintenanceLocation: string;
  maintenanceBy: string;
  description: string;        // Remarks
  cost: string;
  enteredByName?: string | null;
  source?: string | null;
  /** Entered with Update In-Trip Repair Record; tripIdStr is its trip (TRP-…). */
  inTrip?: boolean;
  tripIdStr?: string | null;
  /** In-trip repairs: the trip (db id) and its details, for View Record's trip list. */
  tripDbId?: string | null;
  tripOrigin?: string | null;
  tripDestination?: string | null;
  tripDate?: string | null;
  tripStatus?: string | null;
  tripCategory?: string | null;
  tripDriver?: string | null;
  /** The trip's in-trip repairs: "complete" | "verified" | "returned" | null (open). */
  tripInTripState?: string | null;
  version?: number;
  /** Number of Proof of Payment files attached. */
  proofCount?: number;
  /** Maintenance By toggle; for "Vendor", vendorId links the record to Our Vendors. */
  maintenanceByType?: "Vendor" | "Individual" | null;
  vendorId?: string | null;
  /** Invoice number given by the vendor / individual. */
  invoiceNumber?: string;
  /** YYYY-MM-DD, "" when not given. */
  invoiceDate?: string;
  /** "Notify me when this is due again" — the odometer to alert at ("" = no reminder). */
  remindAtOdometer?: string;
  /** The repairs (older records: one line built from the record's own fields). */
  repairLines?: RepairLine[];
  /** Only on Our Vendors → View Record rows. */
  truckCode?: string | null;
  truckRegistration?: string | null;
};

/** A Proof of Payment file on a maintenance record (5 images + 3 PDFs max). */
export type MaintenanceProof = {
  id: string;
  recordId: string;
  kind: "image" | "pdf";
  fileName: string;
  sizeBytes: number;
  uploadedByName: string | null;
  createdAt: string | null;
};

export const PROOF_MAX_IMAGES = 5;
export const PROOF_MAX_PDFS = 3;
export const PROOF_MAX_BYTES = 10 * 1024 * 1024;

