"""The start-up guard that skips an ENUM change which would drop stored values
(main._enum_change_drops_data) must read values that hold brackets themselves.
It once stopped at the ")" inside 'IMPORT TRIP (OUTSTATION)', thought SHIFTING
and RETURN TRIP would be lost, and skipped widening trips.trip_category
(found 2026-12-10 rehearsing the deploy on a copy of the live data)."""
import main

WIDEN = ("ALTER TABLE trips MODIFY COLUMN trip_category ENUM('LOCAL','LOCAL CFS','OUTSTATION',"
         "'IMPORT TRIP (OUTSTATION)','EXPORT TRIP (OUTSTATION)','SHIFTING','RETURN TRIP')")


class _Conn:
    def __init__(self, present):
        self.present = present

    def execute(self, _sql):
        return [(v,) for v in self.present]


def test_values_with_brackets_are_read_whole():
    m = main._ENUM_MODIFY_RE.search(WIDEN)
    assert main._ENUM_VALUE_RE.findall(m.group(3)) == [
        "LOCAL", "LOCAL CFS", "OUTSTATION", "IMPORT TRIP (OUTSTATION)", "EXPORT TRIP (OUTSTATION)", "SHIFTING", "RETURN TRIP"]


def test_widening_the_trip_category_is_allowed():
    present = ["LOCAL", "LOCAL CFS", "OUTSTATION", "SHIFTING", "RETURN TRIP", None, ""]
    assert main._enum_change_drops_data(_Conn(present), WIDEN) is False


def test_a_narrower_list_is_still_refused():
    narrow = "ALTER TABLE trips MODIFY COLUMN trip_category ENUM('LOCAL','OUTSTATION')"
    assert main._enum_change_drops_data(_Conn(["LOCAL", "SHIFTING"]), narrow) is True
    assert main._enum_change_drops_data(_Conn(["IMPORT TRIP (OUTSTATION)"]), WIDEN.replace(",'IMPORT TRIP (OUTSTATION)'", "")) is True
