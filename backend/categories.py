"""Trip categories.

Outstation was split (2026-12-07) into IMPORT TRIP (OUTSTATION) and EXPORT TRIP
(OUTSTATION). Until told otherwise both work exactly like OUTSTATION did: batta
(the Default Batta grid's OUTSTATION row), km rules, journeys, P&L. Old trips
keep "OUTSTATION" (not offered for new trips) until they're sorted by cargo.
"""

IMPORT_OUTSTATION = "IMPORT TRIP (OUTSTATION)"
EXPORT_OUTSTATION = "EXPORT TRIP (OUTSTATION)"
OUTSTATION = "OUTSTATION"
OUTSTATION_CATS = (OUTSTATION, IMPORT_OUTSTATION, EXPORT_OUTSTATION)

# Every value the trips.trip_category column holds, in display order.
ALL = ("LOCAL", "LOCAL CFS", OUTSTATION, IMPORT_OUTSTATION, EXPORT_OUTSTATION, "SHIFTING", "RETURN TRIP")

LABELS = {"OUTSTATION": "Outstation", IMPORT_OUTSTATION: "Import Trip (Outstation)",
          EXPORT_OUTSTATION: "Export Trip (Outstation)", "LOCAL": "Local", "SHIFTING": "Shifting",
          "LOCAL CFS": "Local CFS", "RETURN TRIP": "Return Load (After Import)"}


# How each kind runs (decided 2026-12-07):
#   Import  - loaded from the port to the customer, one way; the way back is a
#             Return Trip (another load) or empty - the journey rules apply.
#   Export  - an empty container out to the factory, the same container back
#             loaded: ONE job, there and back. Its route km (saved one way) count
#             x 2, and it never takes a Return Trip.
#   OUTSTATION (old trips, not yet sorted) keep the Import rules, as before.
JOURNEY_CATS = (OUTSTATION, IMPORT_OUTSTATION)     # may head a journey / take a Return Load
#   Local / Local CFS (2026-12-08) - Tuticorin out to the village / CFS and back:
#             drivers' sheets already end back in Tuticorin (the same CFS runs
#             2 x on a Local CFS sheet what it runs one way on a Shifting one).
#             The way back is the trip's own - never an empty run charged to
#             the truck's next trip. Shifting stays one way.
ROUND_TRIP_CATS = (EXPORT_OUTSTATION, "LOCAL", "LOCAL CFS")   # there and back on one trip


# Cargo a category is locked to (2026-12-09): an Import trip carries IMPORT or
# OPEN LOAD only. Mirrors frontend lib/trip-data.ts CARGO_ONLY.
CARGO_ONLY = {IMPORT_OUTSTATION: ("IMPORT", "OPEN LOAD")}


def cargo_allowed(category: str | None, cargo: str | None) -> bool:
    """Whether this cargo may go on a trip of this category."""
    only = CARGO_ONLY.get((category or "").upper())
    return only is None or (cargo or "").upper() in only


def takes_return(category: str | None) -> bool:
    """A trip a Return Load can come back after (Import, or an old Outstation trip)."""
    return (category or "").upper() in JOURNEY_CATS


def is_round_trip(category: str | None) -> bool:
    """An Export, Local or Local CFS trip: out and back on its own, route km x 2."""
    return (category or "").upper() in ROUND_TRIP_CATS


def legs(category: str | None) -> int:
    """How many times the route's one-way km a trip of this category runs loaded."""
    return 2 if is_round_trip(category) else 1


def is_outstation(category: str | None) -> bool:
    """OUTSTATION, or one of its Import / Export trips."""
    return (category or "").upper() in OUTSTATION_CATS


def batta_type(category: str | None) -> str | None:
    """The Default Batta row a trip of this category reads (Import / Export → OUTSTATION)."""
    return OUTSTATION if is_outstation(category) else category
