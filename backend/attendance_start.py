"""The first day a driver or staff member's attendance counts (2026-12-23).

Their Date of Joining; when that's blank, the day they were added to the ERP
(India time). Before it they aren't listed on the attendance pages, aren't
counted as "Not Marked" and can't be marked. Days already marked before it
are kept and shown.
"""
from datetime import date, datetime, timezone
from typing import Optional
from zoneinfo import ZoneInfo

_IST = ZoneInfo("Asia/Kolkata")


def attendance_start(date_of_joining: Optional[date], created_at: Optional[datetime]) -> Optional[date]:
    if date_of_joining:
        return date_of_joining
    if created_at:
        when = created_at if created_at.tzinfo else created_at.replace(tzinfo=timezone.utc)
        return when.astimezone(_IST).date()
    return None


def start_of(person) -> Optional[date]:
    return attendance_start(getattr(person, "date_of_joining", None), getattr(person, "created_at", None))


def before_start_message(person, day: date) -> Optional[str]:
    """Why `day` can't be marked for this person, or None when it can."""
    start = start_of(person)
    if start is None or day >= start:
        return None
    how = "joined" if getattr(person, "date_of_joining", None) else "was added to the ERP"
    return (f"{person.name} {how} on {start.strftime('%d-%m-%Y')}, so attendance can't be marked for "
            f"{day.strftime('%d-%m-%Y')}. If the joining date is wrong, change it on their profile first.")
