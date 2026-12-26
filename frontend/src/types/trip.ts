export type TripStatus =
  | "Assigned"
  | "Started"
  | "Loaded"
  | "On-Transit"
  | "Reached"
  | "Unloaded"
  | "Completed"
  | "Cancelled";

/** OUTSTATION was split into IMPORT / EXPORT TRIP (OUTSTATION) on 2026-12-07; old trips keep "OUTSTATION". */
export type TripCategory = "LOCAL" | "LOCAL CFS" | "OUTSTATION" | "IMPORT TRIP (OUTSTATION)" | "EXPORT TRIP (OUTSTATION)" | "SHIFTING" | "RETURN TRIP";

export type MovementCategory = "Own Fleet" | "Third-Party Transporter";

export type CargoClassification =
  | "IMPORT"
  | "EXPORT"
  | "EMPTY"
  | "CFS LADEN"
  | "OPEN LOAD"
  | "COASTAL"
  | "RETURN TRIP";

export type ContainerSpecification =
  | "20 FT CONTAINER"
  | "40 FT CONTAINER"
  | "2 X 20 FEET CONTAINERS"
  | "OPEN LOAD CARGO";

export type BillTo = "CUSTOMER" | "CONSIGNEE" | "SELF/CGI";

export type PaymentType = "Credit" | "Cash" | "Fuel" | "To Be Paid";

export type DriverAdvancePaymentMethod = "None" | "CASH" | "NEFT/IMPS/UPI" | "Both";

export type DriverCompensationType = "Normal" | "DEFAULT" | "CUSTOM";

export type Trip = {
  id: string;
  tripId: string;
  status: TripStatus;
  assignedDate: string;
  /** When the driver pressed "Mark as Started" in the driver app; null when the office started it. */
  driverStartedAt?: string | null;
  /** Set when the driver pressed Mark as Trip Completed in the driver app (UTC). */
  driverCompletedAt?: string | null;
  /** The advance the driver says he received, typed on Start Trip in the driver app (₹). */
  driverReceivedAdvance?: number | null;
  /** The advance confirmed again on Complete Trip in the driver app (₹). */
  driverEndAdvance?: number | null;
  /** Days the driver marked On Halt in the app during this trip. */
  driverHaltDays?: number | null;

  // Booking Information
  bookingReferenceNo: string;
  bookingCreatedDate: string;
  tripCategory: TripCategory | "";
  movementCategory: MovementCategory | "";

  // Customer Information
  customerId: string;
  shipperConsignee: string;

  // Cargo Information
  cargoClassification: CargoClassification | "";
  containerSpecification: ContainerSpecification | "";
  containerNumber: string;
  containerNumber1: string;
  containerNumber2: string;
  cargoReference: string;
  releaseOrderReference: string;
  cargoWeight: string;

  // Route Information
  origin: string;
  destination: string;

  // Shipping Information
  shippingLine: string;
  vesselName: string;

  // Vehicle & Trip Assignment
  scheduledDate: string;
  driverId: string;
  vehicleId: string;

  // Payment & Advances
  billTo: BillTo | "";
  paymentType: PaymentType | "";
  customerCashAdvance: string;
  customerFuelAdvanceAmount: string;
  customerFuelAdvanceLitres: string;

  // Driver Compensation
  driverAdvanceAmount: string;
  driverAdvancePaymentMethod: DriverAdvancePaymentMethod | "";
  driverAdvance: string;
  initialDisbursedAdvance?: string;
  driverCompensationType: DriverCompensationType | "";
  // RETURN TRIP only: batta is normally paid beforehand and excluded from Net
  // Payable; set true to mark this return trip's batta as still owed.
  isBattaApplicable: boolean;
  // SHIFTING only: shifting trips aren't billed to a customer by default, so
  // Payment & Advances stays locked; set true to mark this shifting trip as
  // billable instead, unlocking that section.
  isBillingApplicable: boolean;

  // Transport Cost Details
  openLoadHireType?: "Ton Based" | "Fixed" | "";
  ratePerTon?: string;
  transportHireAmount: string;
  transportCrossingAmount: string;
  transportCommissionAmount?: string;

  // Commercial Manager inputs at assignment
  approxKm?: string;
  /** Where the Approx KM came from — shown on the Booking Sheet. */
  approxKmSource?: "" | "route" | "recalculated" | "facility" | "typed";
  /** Who typed it (set by the server from the login). */
  approxKmBy?: string;
  /** Typed places (Custom Input, Shifting, Export origin): each end's state, its
   * map pin when picked from the place list, and whether it was used as typed. */
  originState?: string;
  destinationState?: string;
  originLat?: string;
  originLon?: string;
  destinationLat?: string;
  destinationLon?: string;
  originTyped?: boolean | null;
  destinationTyped?: boolean | null;
  /** RETURN TRIP only: the trip it comes back after (db id) — the truck's last
   * Outstation trip, or the Return Trip before it — and that trip's code / drop. */
  returnOfTripId?: string | null;
  returnOfTripCode?: string;
  returnOfDestination?: string;
  returnOfOrigin?: string;
  /** In-trip repairs: null (open), "complete" (sent for verification), "verified" or "returned" (sent back). */
  inTripState?: string | null;
  /** Answered "no in-trip expenses" (by Maintenance, or automatically at Sheet Received). */
  noInTripRepair?: boolean;
  returnOfCategory?: string;
  /** OUTSTATION: confirmed as having no Return Trip (the truck came back empty) —
   * when the truck's next Outstation trip was booked. */
  noReturnConfirmedBy?: string;
  noReturnConfirmedAt?: string;
  /** The empty run from that trip's drop to this trip's pickup (km). */
  emptyKmBefore?: string;
  emptyKmSource?: "" | "map" | "same" | "typed" | "back" | "direct" | "via_base";
  /** Who typed it (set by the server from the login). */
  emptyKmBy?: string;
  approxTripDistance?: string;
  liftOnAmount?: string;
  liftOnRemarks?: string;
  chaName?: string;

  // Auditor recheck workflow: flaggedForRecheck && !recheckReturned = "Under
  // Review" (blocked); flaggedForRecheck && recheckReturned = "Returned for
  // Review" (Auditor can Verify or re-Flag). auditVerified = terminal
  // "closed, verified" state — cleared the moment the trip is flagged again.
  // Full history: GET .../recheck-history.
  flaggedForRecheck?: boolean;
  flaggedRemark?: string;
  recheckReturned?: boolean;
  auditVerified?: boolean;
  // Set while a verified trip is back with the Auditor via Flag for
  // Re-Verification (Audit Verified Trips).
  reverificationRemark?: string;
  reverificationBy?: string;
  reverificationAt?: string;
  // Yard Supervisor: advance paid to driver verification
  advanceVerified?: boolean | null;
  advanceVerificationRemark?: string;
  advanceCorrectedAmount?: string;

  // Operational Notes
  internalRemarks: string;
  driverChangeRemark: string;
  bookingInstructions: string;

  // Workflow state (computed by backend)
  hasClosure: boolean;
  hasSheet: boolean;
  tripSheetCollected: boolean;
  tripSheetCollectedAt: string | null;
  tripSheetReceived: boolean;
  tripSheetReceivedAt: string | null;
  /** Reconciliation → Reject Sheet: sent back to Sheet Collection with a reason (cleared when delivered again). */
  tripSheetRejected?: boolean;
  tripSheetRejectReason?: string | null;
  tripSheetRejectedBy?: string | null;
  tripSheetRejectedAt?: string | null;
  /** Reject & Return from Trip Reconciliation: why, by whom, when (until closed again). */
  returnedReason?: string | null;
  returnedBy?: string | null;
  returnedAt?: string | null;
  tripSheetDate: string | null;
  verificationStatus: "pending" | "verified" | "flagged" | "rejected";
  verificationRejectionReason: string | null;
  isInvoiced: boolean;
  invoiceRequired: boolean;
  /** "Use Yard/CFS instead of Routes" — when on, TripFormDialog's "View All
   * CFS" / "View All Yard" reference buttons are available (see lib/lane-places.ts). */
  useYardCfs: boolean;
  /** "Use Custom Input" — when on, Origin/Destination Location in Route
   * Information become free-text instead of being locked to a selected
   * Available Route (or the Shifting/Export restricted dropdowns). */
  useCustomRoute: boolean;
  /** The customer route (Our Customers → destination) picked from Available
   * Routes — the real link to the route; origin/destination are a text
   * snapshot. null for custom routes, return trips and unmatched old trips. */
  customerDestinationId?: string | null;
  /** Customer Information → "Use Custom Input": the customer is typed
   * (customCustomerName) instead of picked from Our Customers (customerId). */
  useCustomCustomer?: boolean;
  customCustomerName?: string | null;
  invoiceWaived: boolean;
  isCombinedInvoice: boolean;
  driverName: string | null;
  truckRegistration: string | null;
  /** The trip's invoice number (from the trip list), so trip searches find it. */
  invoiceNo?: string | null;
  // Lorry Receipt
  lrConsignor?: string;
  lrConsignee?: string;
  lrRefNo?: string;
  lrDescriptionOfGoods?: string;
  lrInvoiceNo?: string;
  lrSbBeNo?: string;
  lrSealNoPackages?: string;
  lrTare?: string;
  lrWeight?: string;
  lrValue?: string;
  lrToPay?: boolean;
  lrToBeBilled?: boolean;
  lrSavedAt?: string | null;
};
