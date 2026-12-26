from __future__ import annotations
import re
from datetime import date, datetime, timezone
# Pydantic v2 resolves a model's annotations via get_type_hints(), which folds
# the class's own namespace into the lookup — so a field literally named
# `date` annotated as `Optional[date]` resolves the type reference to the
# field itself (i.e. None) instead of datetime.date, silently corrupting the
# field into an always-None, "must be null" one. Use this alias for any field
# named `date` to sidestep the name collision.
from datetime import date as _DateType
from decimal import Decimal
from typing import Literal, Optional
from pydantic import computed_field
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

_CONTAINER_RE = re.compile(r'^[A-Z]{4}[0-9]{7}$')

# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------

class OrmBase(BaseModel):
    model_config = ConfigDict(from_attributes=True, protected_namespaces=())

    def model_post_init(self, __context: object) -> None:
        # MySQL DATETIME columns return naive datetimes — stamp them UTC so the
        # JSON serialiser emits "+00:00" and clients can parse them unambiguously.
        for name, value in self.__dict__.items():
            if isinstance(value, datetime) and value.tzinfo is None:
                object.__setattr__(self, name, value.replace(tzinfo=timezone.utc))


# ---------------------------------------------------------------------------
# Trucks
# ---------------------------------------------------------------------------

TruckType = Literal["20 FT RIGID", "20 FT ARTICULATED", "40 FT RIGID", "40 FT ARTICULATED"]


class TruckBase(OrmBase):
    truck_id: str
    branch_registered_to: Optional[str] = None
    registration_number: str
    manufacturer: str
    model_name: str
    truck_type: TruckType
    truck_photos_file_name: Optional[str] = None
    chassis_number: Optional[str] = None
    year_of_manufacture: Optional[str] = None
    tyre_layout: str
    fuel_capacity: Optional[Decimal] = None
    odometer_during_purchase: Optional[Decimal] = None
    odometer: Optional[Decimal] = None
    rc_validity_date: Optional[date] = None
    rc_expenses: Optional[Decimal] = None
    rc_document_url: Optional[str] = None
    fc_expiry_date: Optional[date] = None
    fc_document_file_name: Optional[str] = None
    fc_expenses: Optional[Decimal] = None
    road_tax_date: Optional[date] = None
    road_tax_number: Optional[str] = None
    road_tax_document_file_name: Optional[str] = None
    road_tax_expenses: Optional[Decimal] = None
    insurance_expiry_date: Optional[date] = None
    insurance_expenses: Optional[Decimal] = None
    insurance_document_proof_file_name: Optional[str] = None
    national_permit_number: Optional[str] = None
    national_permit_date: Optional[date] = None
    national_permit_proof_file_name: Optional[str] = None
    national_permit_expenses: Optional[Decimal] = None
    local_permit_number: Optional[str] = None
    local_permit_date: Optional[date] = None
    local_permit_proof_file_name: Optional[str] = None
    local_permit_expenses: Optional[Decimal] = None
    pollution_certificate_date: Optional[date] = None
    pollution_certificate_number: Optional[str] = None
    pollution_certificate_proof_file_name: Optional[str] = None
    pollution_certificate_expenses: Optional[Decimal] = None
    front_view_file_name: Optional[str] = None
    rear_view_file_name: Optional[str] = None
    left_view_file_name: Optional[str] = None
    right_view_file_name: Optional[str] = None


class TruckCreate(TruckBase):
    pass


class TruckUpdate(TruckBase):
    client_version: Optional[int] = None
    truck_id: Optional[str] = None
    registration_number: Optional[str] = None
    manufacturer: Optional[str] = None
    model_name: Optional[str] = None
    truck_type: Optional[TruckType] = None
    tyre_layout: Optional[str] = None
    # Required note when branch_registered_to is actually changing — not an
    # approval, just a record of why. Ignored when branch isn't part of the
    # diff, enforced (400 if blank) when it is — see routers/trucks.py.
    branch_change_note: Optional[str] = None
    # True only for the automatic odometer sync TripSheetDialog fires on every
    # trip sheet save — skips the Truck Edit History log so it isn't flooded
    # with a non-deliberate update on every trip completion. Never applied to
    # the Truck record itself.
    skip_edit_log: bool = False


class TruckOut(TruckBase):
    id: int
    version: int = 1
    # Documents marked Not Applicable: {doc key: {reason, by, at}}
    docs_not_applicable: Optional[dict] = None
    disposal_type: Optional[str] = None
    sold_date: Optional[date] = None
    sold_odometer: Optional[int] = None
    sold_note: Optional[str] = None
    sold_by_name: Optional[str] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    # Present only while a "This Trip Only" branch change is in effect.
    temp_branch_original: Optional[str] = None
    temp_branch_trip_id: Optional[str] = None


class TruckBranchChangeIn(OrmBase):
    mode: Literal["trip_only", "permanent"]
    branch_name: str
    note: Optional[str] = None          # required for both modes — user's reason for the change
    trip_id: Optional[str] = None       # required when mode == "trip_only" (Trip.trip_id, e.g. "TRP-1050")


# ---------------------------------------------------------------------------
# Drivers
# ---------------------------------------------------------------------------

class DriverBase(OrmBase):
    driver_id: str
    name: str
    aadhaar_number: Optional[str] = None
    aadhaar_file_name: Optional[str] = None
    date_of_birth: Optional[date] = None
    date_of_joining: Optional[date] = None
    email: Optional[str] = None
    contact_number: Optional[str] = None
    address: Optional[str] = None

    license_number: Optional[str] = None
    license_expiry_date: Optional[date] = None
    license_file_name: Optional[str] = None
    form_11: Optional[str] = None
    esi_number: Optional[str] = None
    pan_number: Optional[str] = None
    agreement_signed: Optional[str] = None
    bank_name: Optional[str] = None
    bank_branch_name: Optional[str] = None
    account_number: Optional[str] = None
    ifsc_code: Optional[str] = None
    photo_url: Optional[str] = None
    username: Optional[str] = None


class DriverCreate(DriverBase):
    password: str


class DriverUpdate(OrmBase):
    client_version: Optional[int] = None
    name: Optional[str] = None
    aadhaar_number: Optional[str] = None
    aadhaar_file_name: Optional[str] = None
    date_of_birth: Optional[date] = None
    date_of_joining: Optional[date] = None
    email: Optional[str] = None
    contact_number: Optional[str] = None
    address: Optional[str] = None

    license_number: Optional[str] = None
    license_expiry_date: Optional[date] = None
    license_file_name: Optional[str] = None
    form_11: Optional[str] = None
    esi_number: Optional[str] = None
    pan_number: Optional[str] = None
    agreement_signed: Optional[str] = None
    bank_name: Optional[str] = None
    bank_branch_name: Optional[str] = None
    account_number: Optional[str] = None
    ifsc_code: Optional[str] = None
    photo_url: Optional[str] = None
    username: Optional[str] = None
    password: Optional[str] = None


class DriverOut(DriverBase):
    id: int
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None

    @computed_field
    @property
    def attendance_from(self) -> Optional[date]:
        """First day attendance counts: Date of Joining, else the day added (attendance_start.py)."""
        from attendance_start import attendance_start
        return attendance_start(self.date_of_joining, self.created_at)


# ---------------------------------------------------------------------------
# Staff
# ---------------------------------------------------------------------------

SoftwareDesignation = Literal["Admin", "Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance", "Trip Sheet Register", "Yard Supervisor", "Auditor", "Yard Coordinator"]


VALID_DESIGNATIONS = {"Admin", "Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance", "Trip Sheet Register", "Yard Supervisor", "Auditor", "Yard Coordinator"}


class StaffBase(OrmBase):
    staff_id: str
    name: str
    preferred_name: Optional[str] = None

    @field_validator("preferred_name", mode="before")
    @classmethod
    def _tidy_preferred_name(cls, v: object) -> object:
        """Blank means "work it out from the name"."""
        if isinstance(v, str):
            v = " ".join(v.split())
            if len(v) > 60:
                raise ValueError("Preferred name can be at most 60 characters.")
            return v or None
        return v
    department: Optional[str] = None
    designation: Optional[str] = None
    software_designation: SoftwareDesignation = "Trip Sheet Register"

    @field_validator("software_designation", mode="before")
    @classmethod
    def coerce_designation(cls, v: object) -> object:
        if not v or v not in VALID_DESIGNATIONS:
            return "Trip Sheet Register"
        return v
    date_of_birth: Optional[date] = None
    date_of_joining: Optional[date] = None
    email: Optional[str] = None
    contact_number: Optional[str] = None
    address: Optional[str] = None
    branch: Optional[str] = None

    aadhar_number: Optional[str] = None
    aadhar_file_name: Optional[str] = None
    photo_url: Optional[str] = None
    identity_image_url: Optional[str] = None
    username: Optional[str] = None


class StaffCreate(StaffBase):
    password: str


class StaffUpdate(OrmBase):
    client_version: Optional[int] = None
    name: Optional[str] = None
    preferred_name: Optional[str] = None

    @field_validator("preferred_name", mode="before")
    @classmethod
    def _tidy_preferred_name(cls, v: object) -> object:
        """Blank means "work it out from the name"."""
        if isinstance(v, str):
            v = " ".join(v.split())
            if len(v) > 60:
                raise ValueError("Preferred name can be at most 60 characters.")
            return v or None
        return v
    department: Optional[str] = None
    designation: Optional[str] = None
    software_designation: Optional[SoftwareDesignation] = None

    @field_validator("software_designation", mode="before")
    @classmethod
    def coerce_designation(cls, v: object) -> object:
        if v is None:
            return None  # unset = don't update
        if not v or v not in VALID_DESIGNATIONS:
            return "Trip Sheet Register"
        return v
    date_of_birth: Optional[date] = None
    date_of_joining: Optional[date] = None
    email: Optional[str] = None
    contact_number: Optional[str] = None
    address: Optional[str] = None

    aadhar_number: Optional[str] = None
    username: Optional[str] = None
    password: Optional[str] = None


class DeviceInfo(BaseModel):
    id: str
    kind: str = "unknown"
    os: Optional[str] = None
    label: str = ""
    bound_at: Optional[str] = None


class StaffOut(StaffBase):
    id: int
    version: int = 1
    device_bound: bool = False
    devices: list[DeviceInfo] = []
    frozen_at: Optional[datetime] = None
    frozen_by_name: Optional[str] = None
    frozen_reason: Optional[str] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None

    @computed_field
    @property
    def attendance_from(self) -> Optional[date]:
        """First day attendance counts: Date of Joining, else the day added (attendance_start.py)."""
        from attendance_start import attendance_start
        return attendance_start(self.date_of_joining, self.created_at)


# ---------------------------------------------------------------------------
# Customers
# ---------------------------------------------------------------------------

CustomerType = Literal["Transports", "Shipping"]
EntityStatus = Literal["ACTIVE", "INACTIVE", "BLACKLISTED"]


class CustomerBase(OrmBase):
    name: str
    gstin: Optional[str] = None
    contact_personnel_name: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    address: Optional[str] = None
    customer_type: Optional[CustomerType] = None
    is_gta: Optional[str] = None
    applicable_for_e_invoice: Optional[str] = None
    avatar_style: Optional[Literal["notionists", "shapes"]] = None
    avatar_seed: Optional[str] = Field(default=None, max_length=40)


class CustomerCreate(CustomerBase):
    pass


class CustomerUpdate(CustomerBase):
    client_version: Optional[int] = None
    name: Optional[str] = None


class CustomerOut(CustomerBase):
    id: int
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class CustomerOriginBase(OrmBase):
    origin_name: str


class CustomerOriginCreate(CustomerOriginBase):
    pass


class CustomerOriginOut(CustomerOriginBase):
    id: int
    customer_id: int
    created_at: Optional[datetime] = None


class CustomerDestinationBase(OrmBase):
    destination_name: Optional[str] = None
    destination_state: Optional[str] = None
    destination_address: Optional[str] = None
    origin_state: Optional[str] = None
    origin_address: Optional[str] = None
    status: Optional[EntityStatus] = "ACTIVE"
    approx_distance_km: Optional[Decimal] = None
    cargo_classification: Optional[str] = None
    container_type: Optional[str] = None
    weight_in_tons: Optional[str] = None
    # Pinned on the map (both ends, or none) and where the km came from.
    origin_lat: Optional[Decimal] = Field(None, ge=-90, le=90)
    origin_lon: Optional[Decimal] = Field(None, ge=-180, le=180)
    destination_lat: Optional[Decimal] = Field(None, ge=-90, le=90)
    destination_lon: Optional[Decimal] = Field(None, ge=-180, le=180)
    distance_source: Optional[Literal["map", "address", "typed", "auto"]] = None   # auto: Geoapify, from a trip sheet


class CustomerDestinationCreate(CustomerDestinationBase):
    pass


class CustomerDestinationOut(CustomerDestinationBase):
    id: int
    customer_id: int


class CustomerPricingBase(OrmBase):
    # The actual match key. customer_destination (text) is still accepted/
    # returned as a display label, kept in sync server-side from the linked
    # destination — see create_pricing/update_pricing in routers/customers.py.
    customer_destination_id: Optional[int] = None
    customer_destination: Optional[str] = None
    rate: Optional[Decimal] = None
    commission_amount: Optional[Decimal] = None
    remarks: Optional[str] = Field(None, max_length=500)
    status: Optional[EntityStatus] = "ACTIVE"


class CustomerPricingCreate(CustomerPricingBase):
    pass


class CustomerPricingOut(CustomerPricingBase):
    id: int
    customer_id: int


class FinalCustomerPricingBase(OrmBase):
    customer_destination_id: Optional[int] = None
    customer_destination: Optional[str] = None
    actual_hire_amount: Optional[Decimal] = None
    accounts_hire_amount: Optional[Decimal] = None


class FinalCustomerPricingCreate(FinalCustomerPricingBase):
    # Required on create — this is what lets a final price be matched back to
    # its route instead of every one being an ambiguous customer-level value.
    customer_destination_id: int
    customer_destination: str


class FinalCustomerPricingUpdate(FinalCustomerPricingBase):
    client_version: Optional[int] = None


class FinalCustomerPricingOut(FinalCustomerPricingBase):
    id: int
    customer_id: int
    version: int = 1
    created_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Vendors
# ---------------------------------------------------------------------------

class VendorBase(OrmBase):
    name: str
    category: Optional[str] = None
    contact_number: Optional[str] = None
    gstin: Optional[str] = None
    pan: Optional[str] = None
    email: Optional[str] = None
    address: Optional[str] = None
    avatar_style: Optional[Literal["notionists", "shapes"]] = None
    avatar_seed: Optional[str] = Field(default=None, max_length=40)


class VendorCreate(VendorBase):
    pass


class VendorUpdate(VendorBase):
    client_version: Optional[int] = None
    name: Optional[str] = None


class VendorOut(VendorBase):
    id: int
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Driver Assignments
# ---------------------------------------------------------------------------

class DriverAssignmentCreate(OrmBase):
    driver_id: str
    vehicle_id: str


class DriverAssignmentOut(OrmBase):
    id: int
    driver_id: str
    vehicle_id: str


# ---------------------------------------------------------------------------
# Trips
# ---------------------------------------------------------------------------

TripStatus = Literal["Assigned", "Started", "Loaded", "On-Transit", "Reached", "Unloaded", "Completed", "Cancelled"]
TripCategory = Literal["LOCAL", "LOCAL CFS", "OUTSTATION", "IMPORT TRIP (OUTSTATION)", "EXPORT TRIP (OUTSTATION)",
                       "SHIFTING", "RETURN TRIP"]
MovementCategory = Literal["Own Fleet", "Third-Party Transporter"]
CargoClassification = Literal["IMPORT", "EXPORT", "EMPTY", "CFS LADEN", "OPEN LOAD", "COASTAL", "RETURN TRIP"]
ContainerSpecification = Literal["20 FT CONTAINER", "40 FT CONTAINER", "2 X 20 FEET CONTAINERS", "OPEN LOAD CARGO"]
BillTo = Literal["CUSTOMER", "CONSIGNEE", "SELF/CGI"]
PaymentType = Literal["Credit", "Cash", "Fuel", "To Be Paid"]
DriverAdvancePaymentMethod = Literal["None", "CASH", "NEFT/IMPS/UPI", "Both"]
DriverCompensationType = Literal["Normal", "DEFAULT", "CUSTOM"]
VerificationStatus = Literal["pending", "verified", "flagged", "rejected"]


class TripBase(OrmBase):
    trip_id: str
    status: TripStatus = "Assigned"
    assigned_date: Optional[date] = None
    booking_reference_no: str
    booking_created_date: Optional[date] = None
    trip_category: Optional[TripCategory] = None
    movement_category: Optional[MovementCategory] = None
    customer_id: Optional[int] = None
    shipper_consignee: Optional[str] = None
    cargo_classification: Optional[CargoClassification] = None
    container_specification: Optional[ContainerSpecification] = None
    container_number: Optional[str] = None
    container_number_1: Optional[str] = None
    container_number_2: Optional[str] = None
    cargo_reference: Optional[str] = None
    release_order_reference: Optional[str] = None
    cargo_weight: Optional[str] = None
    origin: Optional[str] = None
    destination: Optional[str] = None
    origin_state: Optional[str] = None
    destination_state: Optional[str] = None
    origin_lat: Optional[Decimal] = None
    origin_lon: Optional[Decimal] = None
    destination_lat: Optional[Decimal] = None
    destination_lon: Optional[Decimal] = None
    origin_typed: Optional[bool] = None
    destination_typed: Optional[bool] = None
    shipping_line: Optional[str] = None
    vessel_name: Optional[str] = None
    scheduled_date: Optional[date] = None
    driver_id: Optional[str] = None
    vehicle_id: Optional[str] = None
    bill_to: Optional[BillTo] = None
    payment_type: Optional[PaymentType] = None
    customer_cash_advance: Optional[Decimal] = None
    customer_fuel_advance_amount: Optional[Decimal] = None
    customer_fuel_advance_litres: Optional[Decimal] = None
    driver_advance_amount: Optional[Decimal] = None
    driver_advance_payment_method: Optional[DriverAdvancePaymentMethod] = None
    driver_advance: Optional[Decimal] = None
    initial_disbursed_advance: Optional[Decimal] = None
    driver_compensation_type: Optional[DriverCompensationType] = None
    is_batta_applicable: bool = False
    is_billing_applicable: bool = True
    open_load_hire_type: Optional[Literal["Ton Based", "Fixed"]] = None
    rate_per_ton: Optional[Decimal] = None
    transport_hire_amount: Optional[Decimal] = None
    transport_crossing_amount: Optional[Decimal] = None
    transport_commission_amount: Optional[Decimal] = None
    approx_km: Optional[Decimal] = None
    approx_km_source: Optional[Literal["route", "recalculated", "facility", "typed"]] = None
    # Read-only: the server sets it from the login when the km is typed.
    approx_km_by: Optional[str] = None
    # RETURN TRIP only: the trip it comes back after, and the empty run before it.
    return_of_trip_id: Optional[int] = None
    empty_km_before: Optional[Decimal] = None
    # map / same / typed (a Return Trip); back / direct / via_base (an Outstation
    # trip after one with no Return Trip: back to base, straight from the last
    # drop, or back to base and then on to this pickup).
    empty_km_source: Optional[Literal["map", "same", "typed", "back", "direct", "via_base"]] = None
    # Read-only: the server sets it from the login when the km is typed.
    empty_km_by: Optional[str] = None
    approx_trip_distance: Optional[Decimal] = None
    lift_on_amount: Optional[Decimal] = None
    lift_on_remarks: Optional[str] = None
    cha_name: Optional[str] = None
    flagged_for_recheck: bool = False
    flagged_remark: Optional[str] = None
    recheck_returned: bool = False
    audit_verified: bool = False
    advance_verified: Optional[bool] = None
    advance_verification_remark: Optional[str] = None
    advance_corrected_amount: Optional[Decimal] = None
    internal_remarks: Optional[str] = None
    driver_change_remark: Optional[str] = None
    booking_instructions: Optional[str] = None
    invoice_required: bool = True
    use_yard_cfs: bool = False
    use_custom_route: bool = False
    customer_destination_id: Optional[int] = None
    use_custom_customer: bool = False
    custom_customer_name: Optional[str] = None
    # Which dialog this update came from — only used to label the Trip Edit
    # History event correctly (both TripFormDialog and TripSheetDialog save
    # through this same endpoint); never applied to the Trip record itself.
    edit_context: Optional[Literal["BookingSheet", "TripSheet"]] = None


    @model_validator(mode="after")
    def _clear_billing_for_shifting(self) -> "TripBase":
        # "Is Billing Applicable" only means anything on a SHIFTING trip; force it
        # back to true anywhere else so billing is never accidentally locked on a
        # normal trip.
        if self.trip_category != "SHIFTING":
            self.is_billing_applicable = True
        if self.trip_category == "SHIFTING" and not self.is_billing_applicable:
            self.bill_to = None
            self.payment_type = None
            self.customer_cash_advance = None
            self.customer_fuel_advance_amount = None
            self.customer_fuel_advance_litres = None
        # "Is Batta Applicable" only means anything on a RETURN TRIP; force it off
        # anywhere else so it can never accidentally flip a non-return trip's batta
        # out of Net Payable.
        if self.trip_category != "RETURN TRIP":
            self.is_batta_applicable = False
        return self


class TripCreate(TripBase):
    @field_validator("container_number", "container_number_1", "container_number_2", mode="before")
    @classmethod
    def validate_container_number(cls, v: object) -> object:
        if v is None or v == "":
            return v
        normalized = str(v).strip().upper().replace(" ", "")
        if not _CONTAINER_RE.match(normalized):
            raise ValueError(
                f"Container number must be 4 uppercase letters followed by 7 digits "
                f"(e.g. TWCU2081370), got: {v!r}"
            )
        return normalized


class TripStatusUpdate(OrmBase):
    status: TripStatus


class TripDeleteRequest(OrmBase):
    reason: str


class LRDataSave(OrmBase):
    lr_consignor: Optional[str] = None
    lr_consignee: Optional[str] = None
    lr_ref_no: Optional[str] = None
    lr_description_of_goods: Optional[str] = None
    lr_invoice_no: Optional[str] = None
    lr_sb_be_no: Optional[str] = None
    lr_seal_no_packages: Optional[str] = None
    lr_tare: Optional[str] = None
    lr_weight: Optional[str] = None
    lr_value: Optional[str] = None
    lr_to_pay: bool = False
    lr_to_be_billed: bool = False


class TripOut(TripBase):
    id: int
    # Set when the driver started the trip from the driver app (Assign Trips note).
    driver_started_at: Optional[datetime] = None
    driver_completed_at: Optional[datetime] = None
    # The advance the driver says he received, typed on Start Trip (₹).
    driver_received_advance: Optional[Decimal] = None
    # ...and confirmed again on Complete Trip (₹).
    driver_end_advance: Optional[Decimal] = None
    # Days the driver marked On Halt in the app during this trip.
    driver_halt_days: Optional[int] = None
    # The attached outward trip (return_of_trip_id): its code and drop place.
    return_of_trip_code: Optional[str] = None
    return_of_destination: Optional[str] = None
    return_of_origin: Optional[str] = None
    return_of_category: Optional[str] = None
    # In-trip repairs: None (open) | "complete" (sent for verification) | "verified" | "returned" — In Trip Maintenance's filters.
    in_trip_state: Optional[str] = None
    no_in_trip_repair: Optional[bool] = None     # "No in-trip expenses" (with in_trip_state: sent for verification)
    no_return_confirmed_by: Optional[str] = None
    no_return_confirmed_at: Optional[datetime] = None
    reverification_remark: Optional[str] = None
    reverification_by: Optional[str] = None
    reverification_at: Optional[datetime] = None
    verification_status: VerificationStatus = "pending"
    verification_rejection_reason: Optional[str] = None
    is_invoiced: bool = False
    invoice_waived: bool = False
    # True when this trip's invoice shares its invoice_no with another trip's —
    # i.e. it was generated (or is part of) a combined invoice. See
    # routers/trips.py generate_combined_invoice / get_invoice_group.
    is_combined_invoice: bool = False
    has_closure: bool = False
    has_sheet: bool = False
    trip_sheet_collected: bool = False
    trip_sheet_collected_at: Optional[datetime] = None
    trip_sheet_received: bool = False
    trip_sheet_received_at: Optional[datetime] = None
    trip_sheet_rejected: bool = False
    trip_sheet_reject_reason: Optional[str] = None
    trip_sheet_rejected_by: Optional[str] = None
    trip_sheet_rejected_at: Optional[datetime] = None
    returned_reason: Optional[str] = None
    returned_by: Optional[str] = None
    returned_at: Optional[datetime] = None
    trip_sheet_date: Optional[date] = None
    sheet_hire_amount: Optional[float] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    driver_name: Optional[str] = None
    truck_registration: Optional[str] = None
    # The trip's invoice number, so trip searches find it (2026-12-21).
    invoice_no: Optional[str] = None
    # LR fields
    lr_consignor: Optional[str] = None
    lr_consignee: Optional[str] = None
    lr_ref_no: Optional[str] = None
    lr_description_of_goods: Optional[str] = None
    lr_invoice_no: Optional[str] = None
    lr_sb_be_no: Optional[str] = None
    lr_seal_no_packages: Optional[str] = None
    lr_tare: Optional[str] = None
    lr_weight: Optional[str] = None
    lr_value: Optional[str] = None
    lr_to_pay: bool = False
    lr_to_be_billed: bool = False
    lr_saved_at: Optional[datetime] = None


TripRecheckEventType = Literal["Flagged", "Returned for Review", "Verified", "Verification Undone", "Flagged for Re-Verification"]


class TripRecheckEventOut(BaseModel):
    id: int
    event: TripRecheckEventType
    remark: Optional[str] = None
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime

    class Config:
        from_attributes = True


class TripRecheckEventListOut(BaseModel):
    """One row in the page-wide "Recheck History" log on Audit Flagged Trips —
    every Flag / Return for Review / Verify event ever logged, across every
    trip, enriched with just enough trip context (id, driver, route) to be
    searchable without opening each trip individually."""
    id: int
    trip_id: int
    trip_id_str: str
    driver_name: Optional[str] = None
    vehicle_id: Optional[str] = None
    truck_registration: Optional[str] = None
    origin: Optional[str] = None
    destination: Optional[str] = None
    event: TripRecheckEventType
    remark: Optional[str] = None
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


TripEditEventType = Literal[
    "Booking Created", "Booking Edited", "Trip Sheet Saved", "Trip Updated",
    "Trip Closed", "Verification Confirmed", "Verification Rejected",
    "Trip Deleted", "Trip Restored",
    "Sheet Delivered", "Sheet Delivery Undone", "Sheet Received", "Sheet Rejected", "Sheet Not Received",
    "Sheet Reported Missing", "Advance Checked", "LR Saved", "Resubmitted for Verification",
]


class TripEditEventOut(BaseModel):
    id: int
    event: TripEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime

    class Config:
        from_attributes = True


class TripEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Trip History page —
    every Booking/Trip Sheet/Closure/Verification save ever logged, across
    every trip, enriched with just enough trip context to be searchable
    without opening each trip individually."""
    id: int
    trip_id: int
    trip_id_str: str
    driver_name: Optional[str] = None
    origin: Optional[str] = None
    destination: Optional[str] = None
    event: TripEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    remark: Optional[str] = None
    created_at: datetime


DriverEditEventType = Literal["Driver Created", "Driver Edited", "Driver Deleted", "Driver Restored"]


class DriverEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Our Drivers page —
    every Create/Edit/Delete/Restore ever logged, across every driver,
    enriched with just enough driver identity to be searchable."""
    id: int
    driver_id: int
    driver_id_str: str
    driver_name: str
    event: DriverEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


StaffEditEventType = Literal["Staff Created", "Staff Edited", "Staff Deleted", "Staff Restored"]


class StaffEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Our Staff page —
    every Create/Edit/Delete/Restore ever logged, across every staff member,
    enriched with just enough staff identity to be searchable."""
    id: int
    staff_id: int
    staff_id_str: str
    staff_name: str
    event: StaffEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


class StaffFreezeIn(BaseModel):
    """Freeze / Unfreeze Account — a reason and the owner password (Chat Owner View's)."""
    reason: str = Field(min_length=1, max_length=1000)
    owner_password: str = Field(min_length=1, max_length=200)


class StaffFreezeEventOut(BaseModel):
    id: int
    staff_id: int
    staff_id_str: str
    staff_name: str
    event: Literal["Frozen", "Unfrozen"]
    reason: str
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


TruckEditEventType = Literal["Truck Created", "Truck Edited", "Truck Deleted", "Truck Restored", "Truck Sold"]


class TruckEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Our Fleet page —
    every Create/Edit/Delete/Restore ever logged, across every truck,
    enriched with just enough truck identity to be searchable."""
    id: int
    truck_id: int
    truck_id_str: str
    registration_number: str
    event: TruckEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


CustomerEditEventType = Literal["Customer Created", "Customer Edited", "Customer Deleted", "Customer Restored", "Customer Permanently Deleted", "Pricing Added", "Pricing Edited", "Pricing Deleted", "Final Pricing Added", "Final Pricing Edited", "Final Pricing Deleted", "Route Added", "Route Edited", "Route Deleted", "Origin Added", "Origin Deleted"]


class CustomerEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Our Customers page —
    every Create/Edit/Delete/Restore ever logged, across every customer,
    enriched with just enough customer identity to be searchable."""
    id: int
    customer_id: int
    customer_name: str
    event: CustomerEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime
    details: Optional[str] = None


VendorEditEventType = Literal["Vendor Created", "Vendor Edited", "Vendor Deleted", "Vendor Restored"]


class VendorEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Our Vendors page —
    every Create/Edit/Delete/Restore ever logged, across every vendor,
    enriched with just enough vendor identity to be searchable."""
    id: int
    vendor_id: int
    vendor_name: str
    event: VendorEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


MaintenanceRecordEditEventType = Literal["Record Created", "Record Edited", "Record Deleted"]


class MaintenanceRecordEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Truck Maintenance
    page — every Create/Edit/Delete ever logged, across every maintenance
    record, enriched with just enough truck/record identity to be
    searchable. maintenance_type/record_date are a snapshot taken at log
    time (a deleted record is hard-deleted, so there's nothing to join back
    to for those rows)."""
    id: int
    truck_id: int
    truck_id_str: str
    registration_number: str
    record_id: int
    maintenance_type: str
    record_date: Optional[date] = None
    event: MaintenanceRecordEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


TyreInventoryEditEventType = Literal["Tyre Created", "Tyre Edited", "Tyre Deleted", "Tyre Restored"]


class TyreInventoryEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Tyre Inventory
    page — every Create/Edit/Delete/Restore ever logged, across every tyre
    stock record."""
    id: int
    tyre_id: int
    tyre_number: str
    brand: str
    event: TyreInventoryEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


TyreFitmentEventType = Literal["Tyre Fitted", "Tyre Removed"]


class TyreFitmentEventOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Tyre Management
    page — every fit/remove (including each half of a position swap) ever
    logged, derived directly from TyreFitmentRecord (fitted_by_name/
    removed_by_name were already captured there; this just surfaces them as
    one unified, searchable, page-wide log instead of per-truck only)."""
    id: str
    truck_id: int
    truck_id_str: str
    registration_number: str
    tyre_id: int
    tyre_number: str
    position: str
    event: TyreFitmentEventType
    actor_name: str
    event_date: Optional[date] = None
    remark: Optional[str] = None


FuelLogEditEventType = Literal["Log Created", "Log Edited", "Log Deleted"]


class FuelLogEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Fuel History page."""
    id: int
    truck_id: int
    truck_id_str: str
    registration_number: str
    log_id: int
    log_date: Optional[date] = None
    litres: Optional[Decimal] = None
    event: FuelLogEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


AdBlueEditEventType = Literal["Manufacturer Created", "Manufacturer Edited", "Manufacturer Deleted"]


class AdBlueEditEventOut(BaseModel):
    """One row in the Edit History on Admin → Truck Manufacturers."""
    id: str
    category: Literal["Manufacturer"]
    label: str
    event: AdBlueEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


EmiRecordEditEventType = Literal["EMI Created", "EMI Edited", "EMI Deleted"]


class EmiRecordEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the EMI Tracking page."""
    id: int
    emi_id: int
    emi_name: str
    truck_registration: Optional[str] = None
    event: EmiRecordEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


CompensationEditEventType = Literal["Transaction Added", "Transaction Deleted"]


class CompensationEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Driver/Staff
    Compensation pages — filtered server-side by person_type."""
    id: int
    person_type: Literal["driver", "staff"]
    person_id: int
    person_name: Optional[str] = None
    tx_type: Literal["Advance", "Salary"]
    amount: Decimal
    tx_date: Optional[date] = None
    event: CompensationEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


class ComplianceEditEventOut(BaseModel):
    """One row in the page-wide "Edit History" log on the Compliance &
    Renewals page, derived directly from ComplianceUpdateHistory (already
    populated by Truck create/update — this just surfaces it as one
    searchable log instead of per-truck only)."""
    id: int
    truck_id: int
    truck_id_str: str
    registration_number: str
    document_type: str
    actor_name: str
    created_at: datetime
    action: Optional[str] = None   # None = set / renewed; "Corrected"; "Renewal undone"
    note: Optional[str] = None


BranchEditEventType = Literal["Branch Created", "Branch Edited", "Branch Deleted"]


class BranchEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Branch Management."""
    id: int
    branch_id: int
    name: str
    event: BranchEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


RepairTypeEditEventType = Literal["Repair Type Created", "Repair Type Edited", "Repair Type Deleted"]


class RepairTypeEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Repairs Management."""
    id: int
    repair_type_id: int
    name: str
    event: RepairTypeEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime




MaintenanceCategoryEditEventType = Literal[
    "Category Created", "Category Edited", "Category Deleted",
    "Repair Created", "Repair Edited", "Repair Deleted",
]


class MaintenanceCategoryEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Maintenance
    Management — merges category-level and nested-repair-level events."""
    id: int
    category_id: int
    category_name: str
    repair_id: Optional[int] = None
    repair_name: Optional[str] = None
    event: MaintenanceCategoryEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


SacCodeEditEventType = Literal["SAC Code Created", "SAC Code Edited", "SAC Code Deleted"]


class SacCodeEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on SAC Code Management."""
    id: int
    sac_code_id: int
    code: str
    description: str
    event: SacCodeEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


TripExpenseRateEditEventType = Literal["Trip Expense Rates Updated"]


class TripExpenseRateEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Trip Expenses."""
    id: int
    event: TripExpenseRateEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


DefaultBattaEditEventType = Literal["Default Batta Rate Updated"]


class DefaultBattaEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Default Batta Management."""
    id: int
    branch_id: int
    branch_name: str
    trip_type: str
    cargo_type: str
    amount: Optional[Decimal] = None
    event: DefaultBattaEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


TyreRangeConfigEditEventType = Literal["Tyre Range Config Saved", "Tyre Type Deleted"]


class TyreRangeConfigEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Tyre Range Configuration."""
    id: int
    tyre_type: Optional[str] = None
    event: TyreRangeConfigEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


TruckRunConfigEditEventType = Literal["Run Configuration Saved"]


class TruckRunConfigEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Truck Run Configuration."""
    id: int
    event: TruckRunConfigEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


TyreLayoutTypeConfigEditEventType = Literal["Tyre Quantity Configuration Updated"]


class TyreLayoutTypeConfigEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Tyre Cost Configuration."""
    id: int
    event: TyreLayoutTypeConfigEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


DriverAttendanceEditEventType = Literal[
    "Attendance Marked", "Attendance Updated",
    "Remark Added", "Remark Edited", "Remark Deleted",
]


class DriverAttendanceEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Driver Attendance."""
    id: int
    driver_id: str
    driver_name: str
    date: date
    event: DriverAttendanceEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


StaffAttendanceEditEventType = Literal["Attendance Marked", "Attendance Updated", "Shift Closed", "Shift Resumed"]


class StaffAttendanceEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Staff Attendance —
    Admin-override marks/edits only (see StaffAttendanceEditEvent)."""
    id: int
    staff_id: int
    staff_name: str
    date: date
    event: StaffAttendanceEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


HolidayEditEventType = Literal["Holiday Created", "Holiday Updated", "Holiday Deleted"]


class HolidayEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Staff Holidays."""
    id: int
    holiday_date: date
    name: str
    event: HolidayEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


DriverAssignmentEditEventType = Literal["Driver Assigned", "Assignment Removed"]


class DriverAssignmentEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Assign Drivers."""
    id: int
    driver_id: str
    driver_name: str
    vehicle_id: Optional[str] = None
    event: DriverAssignmentEditEventType
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


LeaveRequestEditEventType = Literal["Leave Requested", "Leave Approved", "Leave Rejected"]


class LeaveRequestEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Leave Approvals —
    derived directly from LeaveRequest itself (status/decided_by_name/
    decided_at already live on the row), no dedicated event table needed."""
    id: int
    applicant_name: str
    category: str
    event: LeaveRequestEditEventType
    actor_name: str
    created_at: datetime


PaymentRequestEditEventType = Literal["Approved for Payment", "Rejected by Accounts", "Marked as Paid"]


class PaymentRequestEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Payment Requests —
    derived directly from the underlying chat payment message's own
    finance_decided_by_name/paid_by_name fields, no dedicated event table
    needed."""
    id: str
    description: str
    amount: str
    event: PaymentRequestEditEventType
    actor_name: str
    created_at: datetime


EditApprovalEditEventType = Literal["Edit Request Approved", "Edit Request Rejected"]


class EditApprovalEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Edit Approvals —
    derived directly from EditApprovalRequest itself (status/approved_by_name/
    approved_at already live on the row), no dedicated event table needed."""
    id: int
    staff_name: str
    resource_type: str
    resource_name: str
    event: EditApprovalEditEventType
    actor_name: str
    created_at: datetime


DeletionApprovalEditEventType = Literal["Deletion Approved", "Deletion Rejected"]


class DeletionApprovalEditEventListOut(BaseModel):
    """One row in the page-wide "Edit History" log on Deletion Approvals —
    derived directly from DeletionApprovalRequest itself (status/
    approved_by_name/approved_at already live on the row), no dedicated event
    table needed."""
    id: int
    requested_by_name: str
    resource_type: str
    resource_name: str
    event: DeletionApprovalEditEventType
    actor_name: str
    created_at: datetime


class UsageHeartbeatIn(BaseModel):
    """Posted every ~5 minutes (and on tab-hide/unload/path-change) by
    useUsageHeartbeat.ts. `module` is the sidebar section title the user is
    currently under (see lib/usage-modules.ts), not a raw path."""
    module: str
    active_seconds: int
    idle_seconds: int


class ModuleUsageOut(BaseModel):
    module: str
    active_seconds: int
    idle_seconds: int
    visit_count: int


class UsageSessionOut(BaseModel):
    id: int
    login_at: datetime
    logout_at: Optional[datetime] = None
    ended_reason: Optional[str] = None
    total_active_seconds: int
    total_idle_seconds: int


class ActionLogRowOut(BaseModel):
    """One row from the dynamic, auto-discovered union across every
    `*EditEvent`-shaped table (see routers/usage_analytics.py) — the same
    "who did what, when" data already shown on each entity's own Edit
    History, just aggregated here per employee for a usage summary."""
    source: str
    event: str
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


class DailyActiveSecondsOut(BaseModel):
    """One IST calendar day's total active seconds for one staff member,
    summed across every login session that started that day — see Mark
    Attendance's "Total Working Time" (routers/usage_analytics.py
    get_daily_active)."""
    date: str
    active_seconds: int


class UsageOverviewRowOut(BaseModel):
    """One row per employee on the SW Usage Analytics overview table."""
    staff_id: int
    staff_name: str
    staff_role: Optional[str] = None
    is_online: bool
    last_seen_at: Optional[datetime] = None
    total_active_seconds: int
    total_idle_seconds: int
    total_login_seconds: int
    action_count: int


class UsageDetailOut(BaseModel):
    """One employee's full breakdown for the selected date range."""
    staff_id: int
    staff_name: str
    staff_role: Optional[str] = None
    total_active_seconds: int
    total_idle_seconds: int
    total_login_seconds: int
    action_count: int
    modules: list[ModuleUsageOut]
    sessions: list[UsageSessionOut]
    recent_actions: list[ActionLogRowOut]


class AuditVerifiedTripOut(BaseModel):
    """One row on the "Audit Verified Trips" page — a trip whose most recent
    recheck event is Verified, whether it was disputed-then-fixed or verified
    proactively clean. The full Flag/Return/Verify chain (if any) is fetched
    separately via GET /trips/{id}/recheck-history for the expandable detail."""
    trip_id: int
    trip_id_str: str
    driver_name: Optional[str] = None
    origin: Optional[str] = None
    destination: Optional[str] = None
    scheduled_date: Optional[date] = None
    verified_by: str
    verified_role: Optional[str] = None
    verified_at: datetime
    verified_remark: Optional[str] = None
    # True if this trip was ever flagged before this verification (i.e. it
    # closed out a dispute) vs. proactively verified without ever being
    # flagged — lets the page distinguish the two at a glance.
    was_disputed: bool = False


class PendingAuditTripOut(BaseModel):
    """One row on the "Pending Audit" page — a trip verified by Accounts that
    the Auditor hasn't verified or flagged yet."""
    trip_id: int
    trip_id_str: str
    driver_name: Optional[str] = None
    vehicle_id: Optional[str] = None
    truck_registration: Optional[str] = None
    origin: Optional[str] = None
    destination: Optional[str] = None
    scheduled_date: Optional[date] = None


# ---------------------------------------------------------------------------
# Trip Closure
# ---------------------------------------------------------------------------

PaymentMode = Literal["Cash", "UPI", "Bank Transfer", "Cheque", "NEFT / RTGS"]
BillTo = Literal["CUSTOMER", "CONSIGNEE", "SELF/CGI"]


class TripClosureCreate(OrmBase):
    # Optimistic locking — client echoes back the version it last saw
    client_version: Optional[int] = None

    # 1. Shipment Information
    booking_no: Optional[str] = None
    container_no: Optional[str] = None
    release_order_no: Optional[str] = None
    container_type: Optional[str] = None
    line: Optional[str] = None
    load_type: Optional[str] = None
    movement_category: Optional[MovementCategory] = None

    # 2. Assignment
    vehicle_id: Optional[str] = None
    driver_id: Optional[str] = None
    assignment_date: Optional[date] = None

    # 3. Route
    from_location: Optional[str] = None
    to_location: Optional[str] = None
    trip_completed_date: Optional[date] = None

    # 4. Billing
    hire_amount: Optional[Decimal] = None
    transport_amount: Optional[Decimal] = None
    billing_amount: Optional[Decimal] = None
    advance_amount: Optional[Decimal] = None
    driver_advance: Optional[Decimal] = None
    additional_driver_advance: Optional[Decimal] = None
    payment_mode: Optional[PaymentMode] = None
    bill_to: Optional[BillTo] = None

    # 5. Halt Information
    company_halt_days: Optional[int] = 0
    party_halt_days: Optional[int] = 0
    halt_remarks: Optional[str] = None
    driver_halt_compensation: Optional[Decimal] = None
    company_halt_pay: Optional[Decimal] = None
    party_halt_pay: Optional[Decimal] = None
    closure_remarks: Optional[str] = None


class TripCloseIn(TripClosureCreate):
    """Close Trip / Booking Sheet save. payment_type isn't a closure column —
    it's the trip's Payment Type, chosen at Close Trip (it used to be on the
    Trip Form) and saved onto the trip. Omitted = leave the trip's as it is."""
    payment_type: Optional[PaymentType] = None
    # The trip's container number(s), checked and corrected at Close Trip
    # (2026-12-23: optional at Assign Trip, required when the trip is first
    # closed). Saved onto the trip and its sheet. Omitted = leave as they are.
    container_number: Optional[str] = None
    container_number_1: Optional[str] = None
    container_number_2: Optional[str] = None

    @field_validator("container_number", "container_number_1", "container_number_2", mode="before")
    @classmethod
    def validate_close_container(cls, v: object) -> object:
        if v is None or v == "":
            return None
        normalized = str(v).strip().upper().replace(" ", "")
        if not _CONTAINER_RE.match(normalized):
            raise ValueError(
                f"Container number must be 4 uppercase letters followed by 7 digits "
                f"(e.g. TWCU2081370), got: {v!r}"
            )
        return normalized


class TripClosureOut(TripClosureCreate):
    id: int
    trip_id: int
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None



# ---------------------------------------------------------------------------
# Trip Sheet
# ---------------------------------------------------------------------------

class TripSheetCreate(OrmBase):
    # Optimistic locking — client echoes back the version it last saw
    client_version: Optional[int] = None
    # Admin only: why this new sheet is saved while an earlier closed trip of the
    # truck has no sheet yet (trip_km.missing_sheets). Not stored on the sheet.
    skip_reason: Optional[str] = Field(None, max_length=300, exclude=True)   # never sent back

    trip_sheet_no: Optional[str] = None
    booking_reference_no: Optional[str] = None
    container_number: Optional[str] = None
    container_number_1: Optional[str] = None
    container_number_2: Optional[str] = None
    container_type: Optional[str] = None
    line: Optional[str] = None
    trip_type: Optional[str] = None
    vehicle_id: Optional[str] = None
    driver_id: Optional[str] = None
    booking_date: Optional[date] = None
    trip_scheduled_date: Optional[date] = None
    trip_completed_date: Optional[date] = None
    trip_closed_date: Optional[date] = None
    trip_sheet_date: Optional[date] = None
    from_location: Optional[str] = None
    to_location: Optional[str] = None
    clearing_agent: Optional[str] = None
    hire_amount: Optional[Decimal] = None
    open_load_hire_type: Optional[Literal["Ton Based", "Fixed"]] = None
    rate_per_ton: Optional[Decimal] = None
    start_km: Optional[Decimal] = None
    end_km: Optional[Decimal] = None
    total_km: Optional[Decimal] = None
    cargo_weight: Optional[Decimal] = None
    driver_compensation_type: Optional[str] = None
    driver_pay: Optional[Decimal] = None
    driver_advance: Optional[Decimal] = None
    additional_driver_advance: Optional[Decimal] = None
    driver_advance_amount: Optional[Decimal] = None
    driver_balance: Optional[Decimal] = None
    total_halt_days: Optional[int] = 0
    halt_remarks: Optional[str] = None
    halt_pay: Optional[Decimal] = None
    port_pass_expense: Optional[Decimal] = None
    weight_sheet_expense: Optional[Decimal] = None
    mamol_expense: Optional[Decimal] = None
    claimable_mamol_expense: Optional[Decimal] = None
    traffic_rto_expense: Optional[Decimal] = None
    lift_on_off_expense: Optional[Decimal] = None
    crane_operator_expense: Optional[Decimal] = None
    parking_expense: Optional[Decimal] = None
    puncture_expense: Optional[Decimal] = None
    spare_parts_expense: Optional[Decimal] = None
    major_repairs: Optional[list] = None
    other_expenses: Optional[Decimal] = None
    trip_expenses_total: Optional[Decimal] = None
    driver_expenses_total: Optional[Decimal] = None
    total_expense: Optional[Decimal] = None
    fuel_cost_approx: Optional[Decimal] = None
    diesel_litres: Optional[Decimal] = None
    diesel_rate: Optional[Decimal] = None
    diesel_total: Optional[Decimal] = None
    diesel_remarks: Optional[str] = None
    diesel_entries: Optional[list] = None  # [{date, odometer, litres, costPerLitre, totalCost, fuelStation}]
    km_variance_remark: Optional[str] = None
    # "one_way" (a Return Trip follows) or "two_way" (comes back empty). No longer asked; kept on old sheets.
    km_basis: Optional[Literal["one_way", "two_way"]] = None
    # Auto Calculate filled these km (not read off the odometer): "start", "end" or "both".
    km_auto: Optional[Literal["start", "end", "both"]] = None
    toll_charges: Optional[Decimal] = None
    toll_count: Optional[int] = 0
    remarks: Optional[str] = None


class TripSheetOut(TripSheetCreate):
    id: int
    trip_id: int
    version: int = 1
    # Read-only (models.TripSheet.party_halt_pay): customer-caused halt pay.
    party_halt_pay: Optional[float] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Trip Invoice
# ---------------------------------------------------------------------------

class ServiceLineSchema(OrmBase):
    descriptionOfService: Optional[str] = None
    sacCode: Optional[str] = None
    gstRate: Optional[str] = None
    quantity: Optional[str] = None
    rate: Optional[str] = None


class TripInvoiceCreate(OrmBase):
    invoice_no: Optional[str] = None
    invoice_date: Optional[date] = None
    invoice_type: Optional[str] = None
    bill_to: Optional[str] = None
    gst_number: Optional[str] = None
    mode_of_shipment: Optional[str] = None
    container_type: Optional[str] = None
    cfs: Optional[str] = None
    shipping_line: Optional[str] = None
    vessel_name: Optional[str] = None
    origin: Optional[str] = None
    destination: Optional[str] = None
    container_no: Optional[str] = None
    consignee: Optional[str] = None
    services: Optional[list] = None
    bank_name: Optional[str] = None
    branch_name: Optional[str] = None
    account_number: Optional[str] = None
    ifsc_code: Optional[str] = None
    contact_person: Optional[str] = None
    email: Optional[str] = None
    contact: Optional[str] = None
    narration: Optional[str] = None
    gst_applicable: Optional[str] = "No"
    igst_applicable: Optional[str] = "No"


class TripInvoiceOut(TripInvoiceCreate):
    id: int
    trip_id: int
    version: int = 1
    is_combined: bool = False
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# A combined invoice is stored as one TripInvoice row per trip, all sharing the
# same invoice_no (invoice_no is intentionally NOT unique on trip_invoices) —
# grouping by invoice_no is what makes several trips read back as "one invoice".
class CombinedInvoiceTripLine(OrmBase):
    trip_id: int
    mode_of_shipment: Optional[str] = None
    container_type: Optional[str] = None
    cfs: Optional[str] = None
    shipping_line: Optional[str] = None
    vessel_name: Optional[str] = None
    origin: Optional[str] = None
    destination: Optional[str] = None
    container_no: Optional[str] = None
    consignee: Optional[str] = None
    services: Optional[list] = None
    narration: Optional[str] = None


class CombinedInvoiceCreate(OrmBase):
    invoice_date: Optional[date] = None
    invoice_type: Optional[str] = None
    bill_to: Optional[str] = None
    gst_number: Optional[str] = None
    bank_name: Optional[str] = None
    branch_name: Optional[str] = None
    account_number: Optional[str] = None
    ifsc_code: Optional[str] = None
    contact_person: Optional[str] = None
    email: Optional[str] = None
    contact: Optional[str] = None
    gst_applicable: Optional[str] = "No"
    igst_applicable: Optional[str] = "No"
    trips: list[CombinedInvoiceTripLine]


# ---------------------------------------------------------------------------
# Attendance
# ---------------------------------------------------------------------------

AttendanceStatus = Literal["Present", "Absent", "On Leave", "Not Marked", "On Trip", "On Halt", "Leave", "On Workshop"]


class DriverAttendanceCreate(OrmBase):
    driver_id: str
    date: date
    status: AttendanceStatus
    check_in_time: Optional[str] = None
    marked_at: Optional[datetime] = None
    container_specification: Optional[ContainerSpecification] = None
    workshop_advance: Optional[float] = None


class DriverAttendanceUpdate(OrmBase):
    status: AttendanceStatus
    check_in_time: Optional[str] = None
    marked_at: Optional[datetime] = None
    container_specification: Optional[ContainerSpecification] = None
    workshop_advance: Optional[float] = None


class DriverAttendanceOut(OrmBase):
    id: int
    driver_id: str
    date: date
    status: AttendanceStatus
    check_in_time: Optional[str] = None
    marked_at: Optional[datetime] = None
    container_specification: Optional[str] = None
    workshop_advance: Optional[float] = None
    # The selfie the driver sent from the app that day (Proof column), if any.
    proof: Optional["DriverAttendanceProofOut"] = None


class DriverAttendanceProofOut(OrmBase):
    taken_at: Optional[datetime] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    accuracy_m: Optional[int] = None


DriverAttendanceOut.model_rebuild()


class DriverAttendanceRemarkCreate(OrmBase):
    driver_id: str
    date: date
    remark: str
    is_late_entry: bool = False


class DriverAttendanceRemarkUpdate(OrmBase):
    remark: str


class DriverAttendanceRemarkOut(OrmBase):
    id: int
    driver_id: str
    date: date
    remark: str
    is_late_entry: bool = False
    created_at: Optional[datetime] = None


class DriverLateEntryLogCreate(OrmBase):
    date: date
    remark: str


class DriverLateEntryLogOut(OrmBase):
    id: int
    date: date
    remark: str
    created_at: Optional[datetime] = None


class StaffAttendanceCreate(OrmBase):
    staff_id: int
    date: date
    status: AttendanceStatus
    check_in_time: Optional[str] = None
    marked_at: Optional[datetime] = None
    source: Literal["Web", "App"] = "Web"


class StaffAttendanceUpdate(OrmBase):
    status: AttendanceStatus
    check_in_time: Optional[str] = None
    marked_at: Optional[datetime] = None
    source: Optional[Literal["Web", "App"]] = None


class StaffAttendanceOut(OrmBase):
    id: int
    staff_id: Optional[int] = None   # NULL once that staff member is hard-deleted
    staff_name: Optional[str] = None   # snapshot at creation — survives staff_id going NULL
    date: date
    status: AttendanceStatus
    check_in_time: Optional[str] = None
    check_out_time: Optional[str] = None
    marked_at: Optional[datetime] = None
    source: Literal["Web", "App"] = "Web"
    admin_override: bool = False
    auto_closed: bool = False
    closed_by: Optional[str] = None
    # Only populated when ?include_last_active=true and the shift is still
    # open — their real last logged activity (see activity_tracker.last_activity_at),
    # not whether they're "still working": a stale value is a visibility cue
    # for Admin's Close Shift button, not an enforcement signal.
    last_active_at: Optional[datetime] = None


class AttendanceSummaryOut(BaseModel):
    id: str
    code: str
    name: str
    present: int = 0
    absent: int = 0
    on_leave: int = 0
    on_trip: int = 0
    on_halt: int = 0
    leave: int = 0
    on_workshop: int = 0
    not_marked: int
    total_days: int
    # First day their attendance counts (attendance_start.py); days before show "Not joined".
    attendance_from: Optional[date] = None


# Self-service mark attendance (today only — no date field accepted from client)
class StaffSelfMarkCreate(BaseModel):
    staff_id: int
    status: Literal["Present", "Absent", "On Leave"]


# Monthly summary returned by GET /attendance/staff/self-summary
class StaffSelfSummaryOut(BaseModel):
    present: int
    absent: int
    on_leave: int
    not_marked: int
    holidays: int = 0          # Sundays + government/company holidays elapsed this month
    days_elapsed: int
    working_days: int
    percentage: float


# ---------------------------------------------------------------------------
# Holidays (staff attendance only — Sundays are automatic and not stored)
# ---------------------------------------------------------------------------

class HolidayCreate(BaseModel):
    date: date
    name: str
    type: Literal["Government", "Company"] = "Government"


class HolidayOut(OrmBase):
    id: int
    date: date
    name: str
    type: Literal["Government", "Company"] = "Government"
    created_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Edit Approval Requests
# ---------------------------------------------------------------------------

EditApprovalAction = Literal["Edit", "Delete"]
EditApprovalResourceType = Literal["Customer", "Vendor", "BookingSheet", "TripSheet", "TripData", "Trip", "FuelLog", "Driver", "Truck", "MaintenanceRecord", "AdBlueLog", "CfsYardEntry"]
EditApprovalStatus = Literal["Pending", "Approved", "Rejected"]


class DeletionApprovalRequestCreate(OrmBase):
    resource_type: str          # "FuelLog"
    resource_id: int
    resource_name: str
    log_details: Optional[dict] = None
    reason: str


class DeletionApprovalRequestOut(OrmBase):
    id: int
    resource_type: str
    resource_id: int
    resource_name: str
    log_details: Optional[dict] = None
    requested_by_staff_id: int
    requested_by_name: str
    reason: str
    status: str
    admin_note: Optional[str] = None
    approved_by_name: Optional[str] = None
    approved_at: Optional[datetime] = None
    created_at: Optional[datetime] = None
    requester_seen_at: Optional[datetime] = None


class DeletionApprovalActionPayload(OrmBase):
    admin_note: Optional[str] = None


class EditApprovalRequestCreate(OrmBase):
    resource_type: EditApprovalResourceType
    resource_id: int
    resource_name: str
    action: EditApprovalAction
    reason: str
    proposed_changes: Optional[dict] = None


class EditApprovalRequestOut(OrmBase):
    id: int
    staff_db_id: int
    staff_name: str
    staff_code: Optional[str] = None
    resource_type: EditApprovalResourceType
    resource_id: int
    resource_name: str
    action: EditApprovalAction
    reason: str
    proposed_changes: Optional[dict] = None
    admin_note: Optional[str] = None
    approved_by_name: Optional[str] = None
    status: EditApprovalStatus
    approved_at: Optional[datetime] = None
    expires_at: Optional[datetime] = None
    created_at: Optional[datetime] = None
    used_at: Optional[datetime] = None
    requester_seen_at: Optional[datetime] = None


class ApproveDeletePayload(OrmBase):
    admin_note: Optional[str] = None


# ---------------------------------------------------------------------------
# Leave Requests
# ---------------------------------------------------------------------------

LeaveCategory = Literal["Driver", "Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance", "Trip Sheet Register", "Yard Supervisor", "Auditor", "Yard Coordinator"]
LeaveStatus = Literal["Pending", "Approved", "Rejected"]

class ApplicantLookupOut(OrmBase):
    category: LeaveCategory
    applicant_id: int
    applicant_name: str
    applicant_code: str


class LeaveRequestCreate(OrmBase):
    category: LeaveCategory
    applicant_id: int
    applicant_name: str
    applicant_code: Optional[str] = None
    from_date: date
    to_date: date
    reason: Optional[str] = None


class LeaveRequestOut(OrmBase):
    id: int
    category: LeaveCategory
    applicant_id: int
    applicant_name: str
    applicant_code: Optional[str] = None
    from_date: date
    to_date: date
    reason: Optional[str] = None
    status: LeaveStatus
    applied_at: Optional[datetime] = None
    created_at: Optional[datetime] = None
    decided_at: Optional[datetime] = None
    decided_by_name: Optional[str] = None


# ---------------------------------------------------------------------------
# Maintenance Records
# ---------------------------------------------------------------------------

class MaintenanceItemIn(OrmBase):
    """One repair card on Update Maintenance Record. Cost can wait on a
    scheduled job (added later from Scheduled Records); it's required before
    the job goes for approval."""
    repair_type: str
    # Only when it differs from the record's (Maintenance Hub, 2026-12-09).
    maintenance_type: Optional[str] = None
    cost: Optional[Decimal] = None
    maintenance_location: Optional[str] = None
    maintenance_by_type: Optional[Literal["Vendor", "Individual"]] = None
    vendor_id: Optional[int] = None
    maintenance_by: Optional[str] = None
    invoice_number: Optional[str] = None
    invoice_date: Optional[_DateType] = None
    bill_received_date: Optional[_DateType] = None


class MaintenanceItemOut(OrmBase):
    repair_type: str
    maintenance_type: Optional[str] = None
    cost: Optional[Decimal] = None
    maintenance_location: Optional[str] = None
    maintenance_by_type: Optional[str] = None
    vendor_id: Optional[int] = None
    maintenance_by: Optional[str] = None
    invoice_number: Optional[str] = None
    invoice_date: Optional[_DateType] = None
    bill_received_date: Optional[_DateType] = None


class MaintenanceRecordCreate(OrmBase):
    truck_id: int
    date: date                                    # Maintenance Start Date
    maintenance_end_date: Optional[date] = None
    odometer: int
    maintenance_type: str
    repair_type: Optional[str] = None
    compliant: Optional[str] = None               # "Yes" | "No"
    maintenance_location: Optional[str] = None
    maintenance_by: Optional[str] = None
    maintenance_by_type: Optional[Literal["Vendor", "Individual"]] = None
    invoice_number: Optional[str] = None          # given by the vendor / individual
    invoice_date: Optional[_DateType] = None
    vendor_id: Optional[int] = None
    description: Optional[str] = None             # Remarks
    cost: Optional[Decimal] = None
    remind_at_odometer: Optional[int] = None      # "Notify me when this is due again"
    # The repair cards. When given, cost is their total and the record-level
    # cost/location/vendor/invoice fields are filled from them.
    items: Optional[list[MaintenanceItemIn]] = None


class MaintenanceRecordUpdate(OrmBase):
    client_version: Optional[int] = None
    date: Optional[_DateType] = None
    # _DateType, not `date`: the field above shadows the name inside this class.
    maintenance_end_date: Optional[_DateType] = None
    odometer: Optional[int] = None
    maintenance_type: Optional[str] = None
    repair_type: Optional[str] = None
    compliant: Optional[str] = None
    maintenance_location: Optional[str] = None
    maintenance_by: Optional[str] = None
    maintenance_by_type: Optional[Literal["Vendor", "Individual"]] = None
    invoice_number: Optional[str] = None          # given by the vendor / individual
    invoice_date: Optional[_DateType] = None
    vendor_id: Optional[int] = None
    description: Optional[str] = None
    cost: Optional[Decimal] = None
    remind_at_odometer: Optional[int] = None      # sent as null to turn the reminder off
    items: Optional[list[MaintenanceItemIn]] = None  # replaces the repair lines


class MaintenanceRecordOut(OrmBase):
    id: int
    truck_id: int
    date: date
    maintenance_end_date: Optional[date] = None
    odometer: int
    maintenance_type: str
    repair_type: Optional[str] = None
    compliant: Optional[str] = None
    maintenance_location: Optional[str] = None
    maintenance_by: Optional[str] = None
    description: Optional[str] = None
    cost: Optional[Decimal] = None
    entered_by_name: Optional[str] = None
    source: Optional[str] = None
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    maintenance_by_type: Optional[str] = None
    vendor_id: Optional[int] = None
    invoice_number: Optional[str] = None
    invoice_date: Optional[_DateType] = None
    remind_at_odometer: Optional[int] = None
    remind_soon_sent_at: Optional[datetime] = None
    remind_due_sent_at: Optional[datetime] = None
    # Number of Proof of Payment files attached (filled in by the list route).
    proof_count: int = 0
    # The repairs, each with its own cost / location / vendor / invoice.
    repair_lines: list[MaintenanceItemOut] = []
    # Entered with Update In-Trip Repair Record (filled in by the list route), and its trip.
    in_trip: bool = False
    trip_id: Optional[int] = None
    trip_id_str: Optional[str] = None
    # The trip's details for View Record → In-Trip Repair Record's trip list.
    trip_origin: Optional[str] = None
    trip_destination: Optional[str] = None
    trip_date: Optional[_DateType] = None
    trip_status: Optional[str] = None
    trip_category: Optional[str] = None
    trip_driver: Optional[str] = None
    trip_in_trip_state: Optional[str] = None


class VendorMaintenanceRecordOut(MaintenanceRecordOut):
    """A maintenance record as listed under Our Vendors → View Record."""
    truck_code: Optional[str] = None
    truck_registration: Optional[str] = None


class MaintenanceProofOut(OrmBase):
    id: int
    record_id: int
    kind: str
    file_name: str
    size_bytes: int
    uploaded_by_name: Optional[str] = None
    created_at: Optional[datetime] = None


class MaintenanceRequestProofOut(OrmBase):
    id: int
    request_id: int
    kind: str
    file_name: str
    size_bytes: int
    uploaded_by_name: Optional[str] = None
    created_at: Optional[datetime] = None


class MaintenanceRequestOut(OrmBase):
    """A new maintenance record waiting on (or decided in) Maintenance Approvals,
    or a Scheduled job still waiting for its cost."""
    id: int
    truck_id: int
    truck_id_str: Optional[str] = None            # CGI-T0005
    registration_number: Optional[str] = None
    trip_id: Optional[int] = None
    trip_id_str: Optional[str] = None             # TRP-1282, for trip-sheet repairs
    trip_in_trip_state: Optional[str] = None      # in-trip repairs: the trip's set — None | complete | verified | returned
    trip_cancelled: Optional[bool] = None         # its trip was cancelled after the expenses were entered
    source: str
    payload: dict
    status: str
    submitted_by_id: Optional[int] = None
    submitted_by_name: str
    submitted_by_role: Optional[str] = None
    decided_by_name: Optional[str] = None
    decided_at: Optional[datetime] = None
    reject_reason: Optional[str] = None
    record_id: Optional[int] = None
    requester_seen_at: Optional[datetime] = None
    resubmit_count: int = 0
    previous_reject_reason: Optional[str] = None
    resubmitted_at: Optional[datetime] = None
    kind: Optional[str] = None                    # "IN-TRIP REPAIR" | "NORMAL MAINTENANCE" | None (older)
    seen_at: Optional[datetime] = None            # an in-trip repair's notice checked by Admin / Accounts
    seen_by_name: Optional[str] = None
    proof_count: int = 0
    created_at: Optional[datetime] = None


class MaintenanceRejectIn(BaseModel):
    reason: str

    @field_validator("reason")
    @classmethod
    def _reason_required(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("A reason is required to reject a request")
        return v


# ---------------------------------------------------------------------------
# Fuel Logs
# ---------------------------------------------------------------------------

class FuelLogCreate(OrmBase):
    truck_id: int
    date: date
    odometer: int
    litres: Decimal
    price_per_litre: Decimal
    total_cost: Decimal
    fuel_station: Optional[str] = None
    logged_by: Optional[str] = None
    entered_by_name: Optional[str] = None
    source: Optional[str] = None
    # Why a fill worse than the truck's normal was saved anyway (fuel_check.py).
    mileage_reason: Optional[str] = None


class FuelLogUpdate(OrmBase):
    client_version: Optional[int] = None
    date: Optional[_DateType] = None
    odometer: Optional[int] = None
    litres: Optional[Decimal] = None
    price_per_litre: Optional[Decimal] = None
    total_cost: Optional[Decimal] = None
    fuel_station: Optional[str] = None
    logged_by: Optional[str] = None
    entered_by_name: Optional[str] = None
    source: Optional[str] = None
    mileage_reason: Optional[str] = None


class FuelLogOut(OrmBase):
    id: int
    truck_id: int
    date: date
    odometer: int
    litres: Decimal
    price_per_litre: Decimal
    total_cost: Decimal
    distance: Decimal
    mileage: Decimal
    fuel_station: Optional[str] = None
    logged_by: Optional[str] = None
    entered_by_name: Optional[str] = None
    source: Optional[str] = None
    version: int = 1
    created_at: Optional[datetime] = None
    mileage_flag: Optional[str] = None
    mileage_pct: Optional[Decimal] = None
    mileage_normal: Optional[Decimal] = None
    mileage_reason: Optional[str] = None
    mileage_flag_by: Optional[str] = None


class FuelBaseConfigOut(OrmBase):
    id: int
    cost_per_litre: Optional[Decimal] = None
    updated_at: Optional[datetime] = None


class FuelBaseConfigUpdate(OrmBase):
    cost_per_litre: Optional[Decimal] = None


class FuelStats(OrmBase):
    total_distance: Decimal
    total_fuel: Decimal
    average_mileage: Decimal
    last_mileage: Decimal
    best_mileage: Decimal
    worst_mileage: Decimal
    trend_percentage: Decimal
    cost_per_km: Decimal


# ---------------------------------------------------------------------------
# AdBlue Logs (Truck's Adblue History)
# ---------------------------------------------------------------------------

class TripSheetKmCheckIn(BaseModel):
    """The Trip Sheet form's KM readings, checked against the truck's other trips (trip_km.check)."""
    vehicle_id: Optional[str] = None
    trip_scheduled_date: Optional[_DateType] = None
    start_km: Optional[Decimal] = None
    end_km: Optional[Decimal] = None
    # The sheet is open for editing: Geoapify may work out the expected km when the
    # trip and its route have none (credits). Read-only views never spend credits.
    lookup_distance: bool = False
    # The sheet's answer so far: the expected km is one way or both ways.
    km_basis: Optional[Literal["one_way", "two_way"]] = None


class AdBlueLogCreate(OrmBase):
    truck_id: int
    date: date
    odometer: int = Field(ge=0)
    litres: Decimal = Field(gt=0)
    price_per_litre: Decimal = Field(ge=0)
    total_cost: Decimal = Field(ge=0)
    supplier: Optional[str] = Field(default=None, max_length=200)
    remarks: Optional[str] = None


class AdBlueLogUpdate(OrmBase):
    client_version: Optional[int] = None
    date: Optional[_DateType] = None
    odometer: Optional[int] = Field(default=None, ge=0)
    litres: Optional[Decimal] = Field(default=None, gt=0)
    price_per_litre: Optional[Decimal] = Field(default=None, ge=0)
    total_cost: Optional[Decimal] = Field(default=None, ge=0)
    supplier: Optional[str] = Field(default=None, max_length=200)
    remarks: Optional[str] = None


class AdBlueLogOut(OrmBase):
    id: int
    truck_id: int
    date: date
    odometer: int
    litres: Decimal
    price_per_litre: Decimal
    total_cost: Decimal
    supplier: Optional[str] = None
    remarks: Optional[str] = None
    entered_by_name: Optional[str] = None
    version: int = 1
    created_at: Optional[datetime] = None


class AdBlueLogEditEventOut(BaseModel):
    """One row in the Edit History on Truck's Adblue History."""
    id: str
    label: str
    event: Literal["Log Created", "Log Edited", "Log Deleted"]
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


# ---------------------------------------------------------------------------
# Truck Manufacturers (stored in the adblue_manufacturers table)
# ---------------------------------------------------------------------------

class AdBlueManufacturerCreate(OrmBase):
    name: str
    default_price_per_litre: Optional[Decimal] = None


class AdBlueManufacturerUpdate(OrmBase):
    name: Optional[str] = None
    default_price_per_litre: Optional[Decimal] = None


class AdBlueManufacturerOut(OrmBase):
    id: int
    name: str
    default_price_per_litre: Optional[Decimal] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
# ---------------------------------------------------------------------------
# Tyre Inventory
# ---------------------------------------------------------------------------



class TyreInventoryBase(OrmBase):
    brand: str
    tyre_type: Optional[str] = None
    tyre_number: str
    size: Optional[str] = None
    range_km: Optional[int] = 0
    cost: Optional[Decimal] = None
    cost_per_km: Optional[Decimal] = None
    purchase_date: Optional[date] = None
    retread_cost: Optional[Decimal] = None
    retread_count: Optional[int] = 0
    condition: Optional[str] = "New"
    maintenance_by: Optional[str] = None
    maintenance_by_type: Optional[Literal["Vendor", "Individual"]] = None
    vendor_id: Optional[int] = None
    invoice_number: Optional[str] = None          # given by the vendor / individual
    invoice_date: Optional[date] = None


class TyreInventoryCreate(TyreInventoryBase):
    pass


class TyreInventoryUpdate(OrmBase):
    client_version: Optional[int] = None
    brand: Optional[str] = None
    tyre_type: Optional[str] = None
    size: Optional[str] = None
    range_km: Optional[int] = None
    cost: Optional[Decimal] = None
    cost_per_km: Optional[Decimal] = None
    purchase_date: Optional[date] = None
    retread_cost: Optional[Decimal] = None
    retread_count: Optional[int] = None
    condition: Optional[str] = None
    maintenance_by: Optional[str] = None
    maintenance_by_type: Optional[Literal["Vendor", "Individual"]] = None
    vendor_id: Optional[int] = None
    invoice_number: Optional[str] = None
    invoice_date: Optional[date] = None


class TyreDiscardIn(OrmBase):
    reason: str

    @field_validator("reason")
    @classmethod
    def _reason_required(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("A reason is required to discard a tyre")
        return v


class TyreMovementEventOut(OrmBase):
    id: int
    event: str
    actor_name: str
    actor_role: Optional[str] = None
    retread_cost: Optional[Decimal] = None
    expected_range: Optional[int] = None
    retread_count: Optional[int] = None
    retread_done_by: Optional[str] = None
    retread_by_type: Optional[str] = None
    vendor_id: Optional[int] = None
    invoice_number: Optional[str] = None
    invoice_date: Optional[_DateType] = None
    proof_file_name: Optional[str] = None
    proof_size_bytes: Optional[int] = None
    created_at: datetime


class VendorRetreadOut(BaseModel):
    """A retread this vendor did — Our Vendors → View Record → Tyre Retreads."""
    id: int                      # tyre_movement_events.id
    tyre_id: int
    tyre_number: Optional[str] = None
    brand: Optional[str] = None
    tyre_size: Optional[str] = None
    tyre_type: Optional[str] = None
    date: datetime               # when it was moved back to inventory
    retread_cost: Optional[Decimal] = None
    expected_range: Optional[int] = None
    retread_count: Optional[int] = None
    invoice_number: Optional[str] = None
    invoice_date: Optional[_DateType] = None
    proof_file_name: Optional[str] = None
    proof_size_bytes: Optional[int] = None
    actor_name: str


class TyreDataOut(OrmBase):
    tyre: "TyreInventoryOut"
    added_to_inventory_at: Optional[datetime] = None
    movements: list[TyreMovementEventOut] = []


class TyreMoveToInventory(OrmBase):
    """Body for moving a Retread Queue tyre back to Tyre Inventory. "Vendor"
    needs vendor_id (the name is taken from Our Vendors); "Individual" needs
    the typed name in retread_done_by. Invoice fields are optional."""
    retread_cost: Decimal
    expected_range: int
    retread_done_by: str = ""
    retread_by_type: Literal["Vendor", "Individual"] = "Vendor"
    vendor_id: Optional[int] = None
    invoice_number: Optional[str] = Field(default=None, max_length=100)
    invoice_date: Optional[_DateType] = None

    @field_validator("retread_done_by")
    @classmethod
    def _done_by_length(cls, v: str) -> str:
        v = (v or "").strip()
        if len(v) > 200:
            raise ValueError("Name must be 200 characters or fewer")
        return v

    @field_validator("retread_cost")
    @classmethod
    def _cost_non_negative(cls, v: Decimal) -> Decimal:
        if v < 0:
            raise ValueError("Retread cost cannot be negative")
        return v

    @field_validator("expected_range")
    @classmethod
    def _range_positive(cls, v: int) -> int:
        if v <= 0:
            raise ValueError("Expected range must be greater than zero")
        return v


class TyreInventoryOut(TyreInventoryBase):
    id: int
    version: int = 1
    retread_flagged_at: Optional[datetime] = None
    retread_flagged_by: Optional[str] = None
    discarded_at: Optional[datetime] = None
    discarded_by: Optional[str] = None
    discard_reason: Optional[str] = None
    sold_with_truck_at: Optional[datetime] = None
    # Proof of Payment/Invoice — name and size only; the file has its own endpoint.
    proof_file_name: Optional[str] = None
    proof_size_bytes: Optional[int] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


TyreDataOut.model_rebuild()


# What happens to each tyre fitted on a truck that's being sold or deleted.
TyreDisposalAction = Literal["sold", "stock", "retread", "discard"]


class TyreDisposalChoice(BaseModel):
    fitment_id: int
    action: TyreDisposalAction


class TruckTyrePlan(BaseModel):
    """The tyre step of Sell / Delete Truck: one choice per fitted tyre (no
    defaults), plus the date and odometer that close every fitment."""
    removed_date: date
    removed_odometer: int = Field(ge=0)
    tyres: list[TyreDisposalChoice] = []


class TruckRemovalIn(BaseModel):
    tyre_plan: Optional[TruckTyrePlan] = None


class TruckSellIn(BaseModel):
    """Sell Truck: the sale date and odometer also close every fitted tyre."""
    sold_date: date
    sold_odometer: int = Field(ge=0)
    note: Optional[str] = Field(default=None, max_length=2000)
    tyre_plan: Optional[TruckTyrePlan] = None


# ---------------------------------------------------------------------------
# Tyre Fitment
# ---------------------------------------------------------------------------

class TyreFitmentCreate(OrmBase):
    tyre_id: int
    truck_id: int
    position: str
    fitted_odometer: int
    fitted_date: date
    fitted_remark: Optional[str] = None


class TyreFitmentRemove(OrmBase):
    removed_odometer: int
    removed_date: date
    removal_remark: str


class TyreRemarkPresetOut(OrmBase):
    id: int
    scenario: str
    text: str


class TyreRemarkPresetCreate(OrmBase):
    scenario: str
    text: str

    @field_validator("scenario")
    @classmethod
    def _known_scenario(cls, v: str) -> str:
        if v not in ("Attachment", "Removal", "Swap"):
            raise ValueError("Scenario must be Attachment, Removal or Swap")
        return v

    @field_validator("text")
    @classmethod
    def _text_required(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("Remark cannot be empty")
        if len(v) > 200:
            raise ValueError("Remark must be 200 characters or fewer")
        return v


class TyreFitmentBulkRemove(OrmBase):
    """Remove several tyres from one truck in one go. An empty fitment_ids list
    means every tyre currently fitted to the truck."""
    truck_id: int
    fitment_ids: list[int] = []
    removed_odometer: int
    removed_date: date
    removal_remark: str


class TyreFitmentOut(OrmBase):
    id: int
    tyre_id: int
    truck_id: int
    position: str
    fitted_odometer: int
    fitted_date: date
    fitted_by_name: Optional[str] = None
    fitted_remark: Optional[str] = None
    removed_odometer: Optional[int] = None
    removed_date: Optional[date] = None
    removal_remark: Optional[str] = None
    removed_by_name: Optional[str] = None
    created_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Finance — EMI
# ---------------------------------------------------------------------------

class EmiRecordBase(OrmBase):
    emi_name: str
    truck_registration: Optional[str] = None
    loan_number: Optional[str] = None
    bank_name: Optional[str] = None
    loan_amount: Optional[Decimal] = None
    emi_start_date: Optional[date] = None
    emi_end_date: Optional[date] = None
    emi_amount: Optional[Decimal] = None
    tenure_months: Optional[int] = None
    auto_debit_date: Optional[date] = None
    cost_per_month: Optional[Decimal] = None
    monthly_finance_cost: Optional[Decimal] = None
    daily_finance_cost: Optional[Decimal] = None
    emi_cost_per_km: Optional[Decimal] = None


class EmiRecordCreate(EmiRecordBase):
    pass


class EmiRecordUpdate(OrmBase):
    client_version: Optional[int] = None
    emi_name: Optional[str] = None
    truck_registration: Optional[str] = None
    loan_number: Optional[str] = None
    bank_name: Optional[str] = None
    loan_amount: Optional[Decimal] = None
    emi_start_date: Optional[date] = None
    emi_end_date: Optional[date] = None
    emi_amount: Optional[Decimal] = None
    tenure_months: Optional[int] = None
    auto_debit_date: Optional[date] = None
    cost_per_month: Optional[Decimal] = None
    monthly_finance_cost: Optional[Decimal] = None
    daily_finance_cost: Optional[Decimal] = None
    emi_cost_per_km: Optional[Decimal] = None


class EmiRecordOut(EmiRecordBase):
    id: int
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Truck Run Configuration
# ---------------------------------------------------------------------------

class TruckRunConfigItem(OrmBase):
    tyre_layout: str
    km_per_month: Optional[Decimal] = None
    km_per_day: Optional[Decimal] = None


class TruckRunConfigOut(TruckRunConfigItem):
    id: int
    updated_at: Optional[datetime] = None


class TruckRunConfigBulkSave(OrmBase):
    configs: list[TruckRunConfigItem]


class TyreLayoutCostItem(OrmBase):
    tyre_layout: str
    cost: Optional[Decimal] = None


class TyreLayoutCostOut(TyreLayoutCostItem):
    id: int
    updated_at: Optional[datetime] = None


class TyreLayoutCostBulkSave(OrmBase):
    configs: list[TyreLayoutCostItem]


# ---------------------------------------------------------------------------
# Compliance Update History
# ---------------------------------------------------------------------------

class ComplianceUpdateHistoryOut(BaseModel):
    id:               int
    truck_id:         int
    document_type:    str
    updated_at:       datetime
    updated_by_name:  str

    class Config:
        from_attributes = True


# ---------------------------------------------------------------------------
# Truck Branch History
# ---------------------------------------------------------------------------

class OdometerCorrectionIn(BaseModel):
    odometer: int = Field(..., ge=0)
    reason: str = Field(..., min_length=1, max_length=1000)


class OdometerCorrectionOut(OrmBase):
    id: int
    truck_id: int
    old_odometer: int
    new_odometer: int
    reason: str
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


class OdometerInfoOut(BaseModel):
    odometer: int
    max_trip_sheet_end_km: Optional[int] = None
    max_maintenance_odometer: Optional[int] = None
    corrections: list[OdometerCorrectionOut] = []


class TruckBranchHistoryOut(BaseModel):
    id:               int
    truck_id:         int
    from_branch:      Optional[str] = None
    to_branch:        str
    note:             str
    changed_by_name:  str
    changed_at:       datetime

    class Config:
        from_attributes = True


# ---------------------------------------------------------------------------
# Tyre Range Configuration
# ---------------------------------------------------------------------------

class TyreRangeConfigItem(OrmBase):
    tyre_type: str
    range_km: Optional[int] = None
    base_tyre_cost: Optional[float] = None
    base_cost_per_km: Optional[float] = None


class TyreRangeConfigOut(TyreRangeConfigItem):
    id: int
    updated_at: Optional[datetime] = None


class TyreRangeConfigBulkSave(OrmBase):
    configs: list[TyreRangeConfigItem]


class TyreLayoutTypeConfigItem(OrmBase):
    tyre_layout: str
    tyre_type: str
    quantity: Optional[int] = None


class TyreLayoutTypeConfigOut(TyreLayoutTypeConfigItem):
    id: int
    updated_at: Optional[datetime] = None


class TyreLayoutTypeConfigBulkSave(OrmBase):
    configs: list[TyreLayoutTypeConfigItem]


# ---------------------------------------------------------------------------
# Running Cost Calculator
# ---------------------------------------------------------------------------

class RccTyreEntryIn(BaseModel):
    cost: Optional[str] = ""
    range: Optional[str] = ""

class RccLayoutEntryIn(BaseModel):
    month: Optional[str] = ""
    day: Optional[str] = ""

class RccTruckMetricsIn(BaseModel):
    emi_amount: Optional[str] = ""
    emi_per_day: Optional[str] = ""
    emi_per_km: Optional[str] = ""
    mileage: Optional[str] = ""
    tyre_type: Optional[str] = ""
    tyre_per_km: Optional[str] = ""
    maintenance_per_km: Optional[str] = ""
    compliance_cost_per_year: Optional[str] = ""
    adblue_consume_l_per_km: Optional[str] = ""
    adblue_manufacturer_id: Optional[str] = ""
    adblue_per_km: Optional[str] = ""

class RccModeDataIn(BaseModel):
    cost_per_litre: Optional[str] = ""
    tyre_entries: dict[str, RccTyreEntryIn] = {}
    run_entries: dict[str, RccLayoutEntryIn] = {}
    # AdBlue Details: {manufacturer id: price per litre}
    adblue_prices: dict[str, str] = {}
    truck_metrics: dict[str, RccTruckMetricsIn] = {}
    # {tyre_layout: {tyre_type: quantity}} — None = not sent (leave as is).
    tyre_cost_config_qty: Optional[dict[str, dict[str, str]]] = None

class RunningCostStateIn(BaseModel):
    Manual: RccModeDataIn = RccModeDataIn()
    Basic: RccModeDataIn = RccModeDataIn()
    Advanced: RccModeDataIn = RccModeDataIn()


class RccCostPerKmBulkIn(BaseModel):
    mode: str
    # truck business ID (e.g. "CGI-T0001") -> final computed cost/km, or null
    # if that truck currently has no computable value in this mode.
    values: dict[str, Optional[float]] = {}
    # truck business ID -> the parts that add up to it:
    # {"emi", "fuel", "tyre", "maintenance", "compliance"} (each ₹/km or null).
    parts: dict[str, dict[str, Optional[float]]] = {}


# ---------------------------------------------------------------------------
# Finance — Recurring Payments
# ---------------------------------------------------------------------------

RecurringFrequency = Literal["Monthly", "Quarterly", "Yearly"]
RecurringStatus = Literal["Active", "Paused"]


class RecurringPaymentBase(OrmBase):
    title: str
    category: Optional[str] = None
    amount: Decimal
    frequency: RecurringFrequency
    next_due_date: Optional[date] = None
    status: RecurringStatus = "Active"


class RecurringPaymentCreate(RecurringPaymentBase):
    pass


class RecurringPaymentUpdate(OrmBase):
    client_version: Optional[int] = None
    title: Optional[str] = None
    category: Optional[str] = None
    amount: Optional[Decimal] = None
    frequency: Optional[RecurringFrequency] = None
    next_due_date: Optional[date] = None
    status: Optional[RecurringStatus] = None


class RecurringPaymentOut(RecurringPaymentBase):
    id: int
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Finance — Compensation
# ---------------------------------------------------------------------------

CompensationType = Literal["Advance", "Salary"]
PersonType = Literal["driver", "staff"]


class CompensationTransactionCreate(OrmBase):
    person_type: PersonType
    person_id: int
    type: CompensationType
    amount: Decimal
    date: date
    note: Optional[str] = None
    trip_number: Optional[str] = None


class CompensationTransactionOut(OrmBase):
    id: int
    person_type: PersonType
    person_id: int
    person_name: Optional[str] = None   # snapshot at creation — survives the driver/staff record being deleted
    type: CompensationType
    amount: Decimal
    date: date
    note: Optional[str] = None
    trip_number: Optional[str] = None
    created_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Branches
# ---------------------------------------------------------------------------

class BranchBase(OrmBase):
    name: str
    halt_day_fee_20ft: Optional[Decimal] = None
    halt_day_fee_40ft: Optional[Decimal] = None
    party_halt_fee_20ft: Optional[Decimal] = None
    party_halt_fee_40ft: Optional[Decimal] = None
    halt_day_fee_2x20: Optional[Decimal] = None
    halt_day_fee_open_load: Optional[Decimal] = None
    party_halt_fee_2x20: Optional[Decimal] = None
    party_halt_fee_open_load: Optional[Decimal] = None
    driver_halt_day_percentage: Optional[Decimal] = None
    cleaner_batta_fee: Optional[Decimal] = None
    cleaner_batta_fee_20ft: Optional[Decimal] = None
    cleaner_batta_fee_40ft: Optional[Decimal] = None
    cleaner_batta_fee_2x20: Optional[Decimal] = None
    cleaner_batta_fee_open_load: Optional[Decimal] = None
    workshop_batta_fee: Optional[Decimal] = None


class BranchCreate(BranchBase):
    pass


class BranchUpdate(OrmBase):
    client_version: Optional[int] = None
    name: Optional[str] = None
    halt_day_fee_20ft: Optional[Decimal] = None
    halt_day_fee_40ft: Optional[Decimal] = None
    party_halt_fee_20ft: Optional[Decimal] = None
    party_halt_fee_40ft: Optional[Decimal] = None
    halt_day_fee_2x20: Optional[Decimal] = None
    halt_day_fee_open_load: Optional[Decimal] = None
    party_halt_fee_2x20: Optional[Decimal] = None
    party_halt_fee_open_load: Optional[Decimal] = None
    driver_halt_day_percentage: Optional[Decimal] = None
    cleaner_batta_fee: Optional[Decimal] = None
    cleaner_batta_fee_20ft: Optional[Decimal] = None
    cleaner_batta_fee_40ft: Optional[Decimal] = None
    cleaner_batta_fee_2x20: Optional[Decimal] = None
    cleaner_batta_fee_open_load: Optional[Decimal] = None
    workshop_batta_fee: Optional[Decimal] = None


class BranchOut(BranchBase):
    id: int
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Trip Expense Rates
# ---------------------------------------------------------------------------

class TripExpenseRateBase(OrmBase):
    name: str
    port_pass_expense: Optional[Decimal] = None
    port_pass_expense_auto: Optional[bool] = False
    weight_sheet_expense: Optional[Decimal] = None
    weight_sheet_expense_auto: Optional[bool] = False
    mamol_expense: Optional[Decimal] = None
    mamol_expense_auto: Optional[bool] = False
    claimable_mamol_expense: Optional[Decimal] = None
    claimable_mamol_expense_auto: Optional[bool] = False
    traffic_rto_expense: Optional[Decimal] = None
    traffic_rto_expense_auto: Optional[bool] = False
    lift_on_off_expense: Optional[Decimal] = None
    lift_on_off_expense_auto: Optional[bool] = False
    crane_operator_expense: Optional[Decimal] = None
    crane_operator_expense_auto: Optional[bool] = False
    parking_expense: Optional[Decimal] = None
    parking_expense_auto: Optional[bool] = False


class TripExpenseRateCreate(TripExpenseRateBase):
    pass


class TripExpenseRateUpdate(OrmBase):
    client_version: Optional[int] = None
    name: Optional[str] = None
    port_pass_expense: Optional[Decimal] = None
    port_pass_expense_auto: Optional[bool] = None
    weight_sheet_expense: Optional[Decimal] = None
    weight_sheet_expense_auto: Optional[bool] = None
    mamol_expense: Optional[Decimal] = None
    mamol_expense_auto: Optional[bool] = None
    claimable_mamol_expense: Optional[Decimal] = None
    claimable_mamol_expense_auto: Optional[bool] = None
    traffic_rto_expense: Optional[Decimal] = None
    traffic_rto_expense_auto: Optional[bool] = None
    lift_on_off_expense: Optional[Decimal] = None
    lift_on_off_expense_auto: Optional[bool] = None
    crane_operator_expense: Optional[Decimal] = None
    crane_operator_expense_auto: Optional[bool] = None
    parking_expense: Optional[Decimal] = None
    parking_expense_auto: Optional[bool] = None


class TripExpenseRateOut(TripExpenseRateBase):
    id: int
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Repair Types
# ---------------------------------------------------------------------------

class RepairTypeCreate(OrmBase):
    name: str
    default_cost: Optional[Decimal] = None


class RepairTypeUpdate(OrmBase):
    client_version: Optional[int] = None
    name: Optional[str] = None
    default_cost: Optional[Decimal] = None


class RepairTypeOut(OrmBase):
    id: int
    name: str
    default_cost: Optional[Decimal] = None
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class VendorCategoryCreate(OrmBase):
    name: str


class VendorCategoryOut(OrmBase):
    id: int
    name: str
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Maintenance Categories (the "Maintenance Management" admin page)
# ---------------------------------------------------------------------------

class MaintenanceCategoryRepairCreate(OrmBase):
    name: str


class MaintenanceCategoryRepairUpdate(OrmBase):
    client_version: Optional[int] = None
    name: Optional[str] = None


class MaintenanceCategoryRepairOut(OrmBase):
    id: int
    category_id: int
    name: str
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class MaintenanceCategoryCreate(OrmBase):
    name: str


class MaintenanceCategoryUpdate(OrmBase):
    client_version: Optional[int] = None
    name: Optional[str] = None


class MaintenanceCategoryOut(OrmBase):
    id: int
    name: str
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    repairs: list[MaintenanceCategoryRepairOut] = []


# ---------------------------------------------------------------------------
CfsYardKind = Literal["CFS", "YARD", "FUEL"]


class CfsYardEntryCreate(OrmBase):
    kind: CfsYardKind
    name: str
    address: Optional[str] = None
    pincode: Optional[str] = None   # 6 digits, optional
    lat: Optional[float] = Field(None, ge=-90, le=90)     # map pin: both or neither
    lon: Optional[float] = Field(None, ge=-180, le=180)


class CfsYardEntryUpdate(OrmBase):
    client_version: Optional[int] = None
    name: Optional[str] = None
    address: Optional[str] = None   # "" clears it; left out = unchanged
    pincode: Optional[str] = None   # "" clears it; left out = unchanged
    # Map pin: send both to set it, both null to remove it, leave out to keep it.
    lat: Optional[float] = Field(None, ge=-90, le=90)
    lon: Optional[float] = Field(None, ge=-180, le=180)


class CfsYardEntryOut(OrmBase):
    id: int
    kind: CfsYardKind
    name: str
    address: Optional[str] = None
    pincode: Optional[str] = None
    lat: Optional[float] = None
    lon: Optional[float] = None
    pin_label: Optional[str] = None
    version: int = 1
    added_from: Optional[str] = None   # fuel stations typed in a fuel log


class CfsYardEditEventOut(OrmBase):
    """One row of Our Facilities → Edit History."""
    id: int
    entry_id: Optional[int] = None
    kind: str
    name: str
    event: Literal["Created", "Edited", "Deleted", "Restored", "Permanently Deleted"]
    detail: Optional[str] = None
    actor_name: str
    actor_role: Optional[str] = None
    created_at: datetime


# ---------------------------------------------------------------------------
# SAC Codes
# ---------------------------------------------------------------------------

class SacCodeBase(OrmBase):
    description: str
    code: str
    gst_rate: Optional[Decimal] = Decimal("0")
    linked_expense: Optional[str] = None
    auto_populate_invoice_type: Optional[str] = None


class SacCodeCreate(SacCodeBase):
    pass


class SacCodeUpdate(OrmBase):
    client_version: Optional[int] = None
    description: Optional[str] = None
    code: Optional[str] = None
    gst_rate: Optional[Decimal] = None
    linked_expense: Optional[str] = None
    auto_populate_invoice_type: Optional[str] = None


class SacCodeOut(SacCodeBase):
    id: int
    version: int = 1
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Customer Profitability Analytics
# ---------------------------------------------------------------------------

class CustomerProfitabilityRouteOut(BaseModel):
    route: str
    trip_count: int
    revenue: float
    expense: float
    profit: float
    margin_pct: float
    avg_km: float
    counted_trip_count: int = 0
    # Per Cost/KM mode ("Basic" / "Advanced" / "Manual"), the same figures
    # Profitability uses: diesel = km × diesel ₹/km; truck_cost = km × Cost/KM
    # (diesel included). *_missing = trips with km but no figure in that mode
    # (counted as ₹0, shown as incomplete).
    diesel: dict[str, float] = {}
    diesel_missing: dict[str, int] = {}
    truck_cost: dict[str, float] = {}
    cost_missing: dict[str, int] = {}

    class Config:
        from_attributes = True


class CustomerProfitabilityTripOut(BaseModel):
    trip_id: str
    date: Optional[str] = None
    route: str
    revenue: float
    expense: float
    profit: float
    margin_pct: float
    km: float
    # Under review by an Auditor — shown for context, but excluded from this
    # customer's totals (see excluded_from_totals) until resolved.
    flagged_for_recheck: bool = False
    flagged_remark: Optional[str] = None
    excluded_from_totals: bool = False
    # Per Cost/KM mode; None = no figure for this trip's truck in that mode.
    diesel: dict[str, Optional[float]] = {}
    truck_cost: dict[str, Optional[float]] = {}

    class Config:
        from_attributes = True


class CustomerProfitabilityOut(BaseModel):
    customer_id: str
    customer_name: str
    trip_count: int
    flagged_trip_count: int = 0
    total_revenue: float
    total_expense: float
    total_profit: float
    profit_margin_pct: float
    total_km: float
    # A customer typed in by name on the trip (not picked from Our Customers).
    is_custom: bool = False
    # Per Cost/KM mode ("Basic" / "Advanced" / "Manual"), the same figures
    # Profitability uses: diesel = km × diesel ₹/km; truck_cost = km × Cost/KM
    # (diesel included). *_missing = trips with km but no figure in that mode
    # (counted as ₹0, shown as incomplete).
    diesel: dict[str, float] = {}
    diesel_missing: dict[str, int] = {}
    truck_cost: dict[str, float] = {}
    cost_missing: dict[str, int] = {}
    routes: list[CustomerProfitabilityRouteOut]
    recent_trips: list[CustomerProfitabilityTripOut]

    class Config:
        from_attributes = True


class TripPnlRowOut(BaseModel):
    """One row of the Trip Summary (P&L/Mileage) page — the per-trip figures
    derived from its trip sheet, already resolved server-side so the frontend
    never needs to fetch a trip's full sheet just to render the table."""
    id: str
    trip_id: str
    scheduled_date: Optional[str] = None
    driver_name: Optional[str] = None
    truck_registration: Optional[str] = None
    origin: Optional[str] = None
    destination: Optional[str] = None
    hire: float
    expense: float
    pnl: float
    km: float


class TripPnlSummaryOut(BaseModel):
    """Totals aggregate over EVERY trip matching the current filters (not just
    the current page), computed in SQL — paired with one page of `rows` so the
    frontend can lazy-load pages without losing the page-wide totals."""
    total_count: int
    total_hire: float
    total_expense: float
    total_pnl: float
    rows: list[TripPnlRowOut]


# ---------------------------------------------------------------------------
# Dashboard
# ---------------------------------------------------------------------------

class DashboardOverview(OrmBase):
    total_trucks: int
    active_trips: int
    total_drivers: int
    total_staff: int
    pending_leave_requests: int
    compliance_expired: int
    compliance_expiring_soon: int
    monthly_emi_total: Decimal
    active_recurring_payments: int


# ---------------------------------------------------------------------------
# Notifications
# ---------------------------------------------------------------------------

class NotificationOut(OrmBase):
    id: int
    event_type: str
    title: str
    message: Optional[str] = None
    trip_id_str: Optional[str] = None
    booking_reference_no: Optional[str] = None
    target_roles: str
    created_by: Optional[str] = None
    created_by_role: Optional[str] = None
    is_read: bool = False
    created_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Canaan Chat
#
# Wire schemas carry plaintext `text`; the encrypted envelope never leaves the
# server. Bodies are encrypted on write and decrypted on read in routers/chat.py.
# ---------------------------------------------------------------------------

ChatConversationKind = Literal["direct", "group"]
ChatParticipantRole = Literal["member", "admin"]

# Mirrors chat_crypto.MAX_PLAINTEXT_BYTES; enforced here too so an oversized body
# is rejected by validation with a clean 422 before any crypto work happens.
CHAT_MAX_MESSAGE_CHARS = 4000


class ChatMemberOut(OrmBase):
    """Lightweight person summary — deliberately excludes contact details and blobs."""
    staff_id: int
    name: str
    designation: Optional[str] = None
    department: Optional[str] = None
    software_designation: Optional[str] = None
    photo_url: Optional[str] = None
    role: Optional[ChatParticipantRole] = None


class ChatReactionOut(OrmBase):
    """One person's reaction. Sent as the raw per-person list (not pre-counted),
    because the same message goes to every participant and "which one is mine"
    differs for each of them, so the browser groups and highlights."""
    staff_id: int
    staff_name: Optional[str] = None
    emoji: str


class ChatMessageOut(OrmBase):
    id: int
    conversation_id: int
    sender_id: Optional[int] = None
    sender_name: Optional[str] = None
    text: str
    content_type: str = "text"
    media_mime: Optional[str] = None
    duration_ms: Optional[int] = None
    media_filename: Optional[str] = None
    media_size: Optional[int] = None
    # Payment notes only — the recipient's decision, if any.
    payment_status: Optional[str] = None
    payment_decided_by: Optional[int] = None
    payment_decided_by_name: Optional[str] = None
    payment_decided_at: Optional[datetime] = None
    reply_to_id: Optional[int] = None
    created_at: Optional[datetime] = None
    edited_at: Optional[datetime] = None
    deleted: bool = False
    reactions: list[ChatReactionOut] = []


class ChatOwnerConversationOut(OrmBase):
    """One row in the owner-view conversation list — see routers/chat_owner_view.py.
    No unread_count/muted/my_role: the owner isn't a participant in these threads."""
    id: int
    kind: str
    title: str
    members: list[ChatMemberOut] = []
    last_message: Optional[ChatMessageOut] = None
    last_message_at: Optional[datetime] = None
    created_at: Optional[datetime] = None


CHAT_MAX_PAYMENT_AMOUNT = Decimal("10000000")   # 1 crore — a sane ceiling for a chat note, not a real transfer
CHAT_MAX_PAYMENT_NOTE_CHARS = 200


class ChatPaymentDecision(BaseModel):
    status: Literal["approved", "rejected"]


# ---------------------------------------------------------------------------
# Payment Requests (Accounts/Admin) — the second-stage, company-wide view of
# chat payment notes a colleague has already peer-approved. Deliberately a
# narrow, separate shape from ChatMessageOut: this is the only place a payment
# note is ever visible to someone who isn't a participant in that chat, so it
# surfaces exactly the fields needed for finance processing and nothing else
# (no conversation content, no ability to read/edit/delete the underlying chat
# message — those stay behind the normal participant-only chat routes).
# ---------------------------------------------------------------------------

class PaymentRequestOut(BaseModel):
    id: int
    conversation_id: int
    amount: str
    description: str
    asked_by_id: Optional[int] = None
    asked_by_name: Optional[str] = None
    asked_at: Optional[datetime] = None
    # The peer's chat-level decision: "approved" or "rejected". A "rejected"
    # note never reaches finance — approved_by/at below is who made THIS
    # decision either way, not necessarily an approval.
    payment_status: str
    approved_by_id: Optional[int] = None
    approved_by_name: Optional[str] = None
    approved_at: Optional[datetime] = None
    # NULL = awaiting a finance decision (only reachable when payment_status is
    # "approved"). "approved" = Unpaid (authorized, not yet disbursed). "paid"
    # (terminal, only reachable from "approved") and "rejected" (terminal) are
    # the two end states.
    finance_status: Optional[str] = None
    finance_decided_by_id: Optional[int] = None
    finance_decided_by_name: Optional[str] = None
    finance_decided_at: Optional[datetime] = None
    # Set only once "Mark as Paid" is used — a separate, later action from
    # "Approve for Payment", often performed by a different person.
    paid_by_id: Optional[int] = None
    paid_by_name: Optional[str] = None
    paid_at: Optional[datetime] = None
    # True once a proof-of-payment photo has been attached — the photo itself
    # is fetched separately (GET /payment-requests/{id}/proof), not embedded
    # here, so the list stays lightweight.
    has_proof: bool = False


class PaymentRequestDecision(BaseModel):
    status: Literal["approved", "rejected"]


class ChatMessageCreate(BaseModel):
    """A regular text message, or a WhatsApp-Pay-style "payment" card.

    A payment message is cosmetic only — it records "₹500, for fuel" as a
    distinctly-styled chat bubble for the two people to see. No money moves,
    no bank/UPI integration is involved; it's a formatted note, not a transfer.
    """
    text: str = ""
    reply_to_id: Optional[int] = None
    content_type: Literal["text", "payment"] = "text"
    amount: Optional[Decimal] = None
    note: Optional[str] = None

    @model_validator(mode="after")
    def validate_by_type(self) -> "ChatMessageCreate":
        if self.content_type == "text":
            if not self.text or not self.text.strip():
                raise ValueError("Message cannot be empty.")
            if len(self.text) > CHAT_MAX_MESSAGE_CHARS:
                raise ValueError(f"Message is too long (limit {CHAT_MAX_MESSAGE_CHARS} characters).")
        else:  # payment
            if self.amount is None or self.amount <= 0:
                raise ValueError("Enter an amount greater than zero.")
            if self.amount > CHAT_MAX_PAYMENT_AMOUNT:
                raise ValueError(f"Amount is too large (limit ₹{CHAT_MAX_PAYMENT_AMOUNT:,}).")
            if self.note and len(self.note) > CHAT_MAX_PAYMENT_NOTE_CHARS:
                raise ValueError(f"Note is too long (limit {CHAT_MAX_PAYMENT_NOTE_CHARS} characters).")
        return self


CHAT_REACTION_MAX_CHARS = 32   # family / flag / skin-tone emoji are several code points joined


def clean_reaction_emoji(value: Optional[str]) -> Optional[str]:
    """None or blank means "take my reaction back". Otherwise it must look like
    an emoji: at least one non-ASCII symbol and no ASCII letters/digits, spaces
    or control characters, so a reaction can't put arbitrary text on a message."""
    if value is None:
        return None
    value = value.strip()
    if not value:
        return None
    if len(value) > CHAT_REACTION_MAX_CHARS:
        raise ValueError("That isn't a single emoji.")
    has_symbol = any(ord(ch) > 0x7F for ch in value)
    keycap = "⃣" in value   # 1️⃣ / #️⃣ are an ASCII digit or # plus the keycap mark
    bad = any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F
              or (ord(ch) < 0x80 and ch.isalnum() and not keycap)
              or (ord(ch) > 0x7F and ch.isalpha()) for ch in value)
    if not has_symbol or bad:
        raise ValueError("Pick an emoji to react with.")
    return value


class ChatReactionSet(BaseModel):
    """PUT body: the emoji to react with, or null to remove my reaction."""
    emoji: Optional[str] = None

    @field_validator("emoji")
    @classmethod
    def only_an_emoji(cls, v: Optional[str]) -> Optional[str]:
        return clean_reaction_emoji(v)


class ChatMessageEdit(BaseModel):
    text: str

    @field_validator("text")
    @classmethod
    def non_empty(cls, v: str) -> str:
        if v is None or not v.strip():
            raise ValueError("Message cannot be empty.")
        if len(v) > CHAT_MAX_MESSAGE_CHARS:
            raise ValueError(f"Message is too long (limit {CHAT_MAX_MESSAGE_CHARS} characters).")
        return v


class ChatConversationOut(OrmBase):
    id: int
    kind: ChatConversationKind
    title: Optional[str] = None                  # group name, or the peer's name for a direct thread
    peer: Optional[ChatMemberOut] = None         # direct threads only
    has_photo: bool = False                       # groups only — whether a group icon has been set
    member_count: int = 0
    unread_count: int = 0
    muted: bool = False
    my_role: ChatParticipantRole = "member"
    last_message: Optional[ChatMessageOut] = None
    last_message_at: Optional[datetime] = None
    created_at: Optional[datetime] = None
    # Highest message id the *other* side has read (direct threads) — lets the
    # sender render blue "read" ticks correctly on first load, before any live
    # chat_read event arrives. 0 when nobody else has read anything yet.
    peer_last_read_id: int = 0


class ChatConversationDetail(ChatConversationOut):
    members: list[ChatMemberOut] = []


class ChatDirectCreate(BaseModel):
    staff_id: int


class ChatGroupCreate(BaseModel):
    title: str
    member_ids: list[int] = []

    @field_validator("title")
    @classmethod
    def valid_title(cls, v: str) -> str:
        if v is None or not v.strip():
            raise ValueError("Group name cannot be empty.")
        if len(v) > 150:
            raise ValueError("Group name is too long (limit 150 characters).")
        return v.strip()


class ChatGroupUpdate(BaseModel):
    title: str

    @field_validator("title")
    @classmethod
    def valid_title(cls, v: str) -> str:
        if v is None or not v.strip():
            raise ValueError("Group name cannot be empty.")
        if len(v) > 150:
            raise ValueError("Group name is too long (limit 150 characters).")
        return v.strip()


class ChatMembersAdd(BaseModel):
    member_ids: list[int]


class ChatReadPayload(BaseModel):
    message_id: int


class ChatMutePayload(BaseModel):
    muted: bool


class ChatTypingPayload(BaseModel):
    typing: bool


# ---------------------------------------------------------------------------
# Room Summon — Admin-only "come to my room" push (see routers/room_summon.py)
# ---------------------------------------------------------------------------

class RoomSummonCreate(BaseModel):
    target_type: Literal["user", "group"]
    target_id: int


class RoomSummonOut(OrmBase):
    id: int
    summoned_by: Optional[int] = None
    summoned_by_name: Optional[str] = None
    target_type: str
    target_id: int
    target_label: str
    recipient_ids: list[int] = []
    recipient_names: list[str] = []
    created_at: Optional[datetime] = None


# ---------------------------------------------------------------------------
# Events — Admin-scheduled meetings (see routers/events.py)
# ---------------------------------------------------------------------------

class EventTarget(BaseModel):
    target_type: Literal["user", "group"]
    target_id: int


class EventCreate(BaseModel):
    title: str
    description: Optional[str] = None
    location: Optional[str] = None
    starts_at: datetime
    ends_at: Optional[datetime] = None
    targets: list[EventTarget]

    @field_validator("title")
    @classmethod
    def _title_not_blank(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("Title is required.")
        return v

    @field_validator("targets")
    @classmethod
    def _targets_not_empty(cls, v: list["EventTarget"]) -> list["EventTarget"]:
        if not v:
            raise ValueError("Select at least one person or group.")
        return v


class EventOut(OrmBase):
    id: int
    title: str
    description: Optional[str] = None
    location: Optional[str] = None
    starts_at: Optional[datetime] = None
    ends_at: Optional[datetime] = None
    created_by: Optional[int] = None
    created_by_name: Optional[str] = None
    participant_names: list[str] = []
    created_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None
    completed_by_name: Optional[str] = None


# ---------------------------------------------------------------------------
# Notes (Topbar notepad — private per user)
# ---------------------------------------------------------------------------

NOTE_TITLE_MAX = 200
NOTE_BODY_MAX = 50_000           # characters (~25 pages)
NOTE_BODY_MAX_BYTES = 100_000    # stored size — emoji/non-Latin text takes up to 4 bytes per character


def _check_note_body(v: Optional[str]) -> Optional[str]:
    if v is not None and len(v.encode("utf-8")) > NOTE_BODY_MAX_BYTES:
        raise ValueError(f"This note is too large (max {NOTE_BODY_MAX_BYTES // 1000} KB).")
    return v


class NoteCreate(BaseModel):
    title: str = Field(default="", max_length=NOTE_TITLE_MAX)
    body: str = Field(default="", max_length=NOTE_BODY_MAX)
    pinned: bool = False

    @field_validator("body")
    @classmethod
    def _body_bytes(cls, v):
        return _check_note_body(v)


class NoteUpdate(BaseModel):
    title: Optional[str] = Field(default=None, max_length=NOTE_TITLE_MAX)
    body: Optional[str] = Field(default=None, max_length=NOTE_BODY_MAX)
    pinned: Optional[bool] = None

    @field_validator("body")
    @classmethod
    def _body_bytes(cls, v):
        return _check_note_body(v)


class NoteSummaryOut(BaseModel):
    """List entry — no body, so opening Notes never ships every note in full."""
    id: int
    title: str
    preview: str
    size_bytes: int
    pinned: bool
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class NoteOut(OrmBase):
    id: int
    title: str
    body: str
    pinned: bool
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class NoteUsageOut(BaseModel):
    count: int
    max_notes: int
    bytes_used: int
    note_max_bytes: int
    written_today: int
    daily_write_limit: int


class NoteListOut(BaseModel):
    items: list[NoteSummaryOut]
    usage: NoteUsageOut


class NoteSavedOut(BaseModel):
    note: NoteSummaryOut
    usage: NoteUsageOut


class NoteAdminUsageRow(BaseModel):
    staff_id: int
    name: str
    count: int
    bytes_used: int
    writes_today: int
    written_today: int
    blocked_today: int


# ---------------------------------------------------------------------------
# To-do (Topbar task list — private per user)
# ---------------------------------------------------------------------------

TODO_TITLE_MAX = 300


def _clean_todo_title(v: Optional[str]) -> Optional[str]:
    if v is None:
        return v
    v = " ".join(v.split())
    if not v:
        raise ValueError("A task needs some text.")
    return v


class TodoCreate(BaseModel):
    title: str = Field(max_length=TODO_TITLE_MAX)
    due_date: Optional[date] = None
    important: bool = False

    @field_validator("title")
    @classmethod
    def _title(cls, v):
        return _clean_todo_title(v)


class TodoUpdate(BaseModel):
    """Only the fields sent are changed. due_date: null clears the due date."""
    title: Optional[str] = Field(default=None, max_length=TODO_TITLE_MAX)
    done: Optional[bool] = None
    important: Optional[bool] = None
    due_date: Optional[date] = None

    @field_validator("title")
    @classmethod
    def _title(cls, v):
        return _clean_todo_title(v)


class TodoOut(OrmBase):
    id: int
    title: str
    done: bool
    important: bool
    due_date: Optional[date] = None
    done_at: Optional[datetime] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class TodoUsageOut(BaseModel):
    count: int
    max_todos: int


class TodoListOut(BaseModel):
    items: list[TodoOut]
    usage: TodoUsageOut


# ---------------------------------------------------------------------------
# Default Batta Management
# ---------------------------------------------------------------------------

class DefaultBattaRateUpsert(OrmBase):
    branch_id: int
    trip_type: str
    cargo_type: str
    amount: Optional[float] = None


class DefaultBattaRateOut(DefaultBattaRateUpsert):
    id: int
    updated_at: Optional[datetime] = None
