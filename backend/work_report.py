"""Staff Work Report: what each employee actually got done on a day.

Only actions in WORK count; views, clicks, chats and failed attempts never reach
this. Every save-type route is in WORK or NOT_WORK, and a test fails when a new
one is in neither (tests/test_work_report.py).

Saved for good, so any day can be reported on. activity_events is purged after
180 days and usage_sessions goes with a deleted staff record, so:
  work_items      one row per piece of work, written with the activity log's flush
  work_day_staff  one row per employee per day (shift + active time), saved once
                  the day is over — see save_due_days()
"""
import io
import json
import logging
import re
from collections import Counter, namedtuple
from functools import lru_cache
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from fastapi.responses import StreamingResponse
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from sqlalchemy import func
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.orm import Session

import models

log = logging.getLogger("activity")

IST = ZoneInfo("Asia/Kolkata")
QUIET_GAP_MINUTES = 60
REPEAT_WINDOW = timedelta(minutes=10)   # the same record saved again this soon counts once
MAX_DAYS_PER_RUN = 31
ROLE_ORDER = ("Admin", "Commercial Manager", "Assistant Commercial Manager", "Yard Coordinator", "Yard Supervisor", "Trip Sheet Register",
              "Accounts", "Maintenance", "Auditor")
BACKFILL_DONE_KEY = "work_report_backfill_done"

# rec: what the record is — a lookup kind in _LOOKUPS, or None when `field` is
# already its name. field: where to find it in the reply; else the URL's id.
Work = namedtuple("Work", "label group rec field", defaults=(None, None))

WORK = {
    # Trips
    "POST /trips": Work("Trip booked", "Trips", field="trip_id"),
    "POST /ai-fill/bookings/{read_id}/rest": Work("Trip booked", "Trips", field="trip_id"),   # "book the others the same"
    "PUT /trips/{trip_id}": Work("Booking edited", "Trips", "trip"),
    "PATCH /trips/{trip_id}/status": Work("Trip status updated", "Trips", "trip"),
    "POST /trips/{trip_id}/close": Work("Booking sheet completed", "Trips", "trip"),
    "POST /trips/{trip_id}/reject-return": Work("Trip rejected and returned", "Trips", "trip"),
    "POST /drivers/assignments": Work("Driver assigned", "Trips", field="driver_id"),
    "POST /cfs-yard": Work("CFS yard entry added", "Trips"),
    "POST /places": Work("Place added to the place list", "Trips"),
    "PUT /cfs-yard/{entry_id}": Work("CFS yard entry edited", "Trips"),
    # Trip sheets
    "POST /trips/{trip_id}/collect-sheet": Work("Trip sheet collected", "Trip Sheets", "trip"),
    "POST /trips/{trip_id}/flag-sheet-missing": Work("Trip sheet flagged missing", "Trip Sheets", "trip"),
    "POST /trips/{trip_id}/receive-sheet": Work("Trip sheet received", "Trip Sheets", "trip"),
    "POST /trips/{trip_id}/reject-sheet": Work("Trip sheet rejected", "Trip Sheets", "trip"),
    "POST /trips/{trip_id}/sheet": Work("Trip sheet entered", "Trip Sheets", "trip"),
    "POST /trips/{trip_id}/papers": Work("Trip paper photo added", "Trip Sheets", "trip"),
    "PUT /trips/{trip_id}/papers/{paper_id}/image": Work("Trip paper photo edited", "Trip Sheets", "trip"),
    "PATCH /trips/{trip_id}/papers/{paper_id}": Work("Trip paper type changed", "Trip Sheets", "trip"),
    "DELETE /trips/{trip_id}/papers/{paper_id}": Work("Trip paper photo removed", "Trip Sheets", "trip"),
    "PATCH /trips/{trip_id}/lr": Work("LR details entered", "Trip Sheets", "trip"),
    # Driver attendance
    "POST /attendance/drivers": Work("Driver attendance marked", "Driver Attendance", field="driver_id"),
    "PUT /attendance/drivers/{record_id}": Work("Driver attendance edited", "Driver Attendance", field="driver_id"),
    # Customers
    "POST /customers": Work("Customer added", "Customers", field="name"),
    "PUT /customers/{customer_id}": Work("Customer edited", "Customers", "customer"),
    "POST /customers/{customer_id}/destinations": Work("Route added", "Customers", "customer"),
    "PUT /customers/{customer_id}/destinations/{dest_id}": Work("Route edited", "Customers", "customer"),
    "POST /customers/{customer_id}/pricing": Work("Customer pricing added", "Customers", "customer"),
    "PUT /customers/{customer_id}/pricing/{price_id}": Work("Customer pricing edited", "Customers", "customer"),
    "POST /customers/{customer_id}/final-pricing": Work("Final pricing added", "Customers", "customer"),
    "PUT /customers/{customer_id}/final-pricing/{pricing_id}": Work("Final pricing edited", "Customers", "customer"),
    # Accounts
    "POST /trips/{trip_id}/verify": Work("Trip verified", "Accounts", "trip"),
    "POST /trips/{trip_id}/verify-advance": Work("Advance verified", "Accounts", "trip"),
    "POST /trips/{trip_id}/reject-verification": Work("Trip rejected", "Accounts", "trip"),
    "POST /trips/{trip_id}/resubmit-verification": Work("Trip resubmitted", "Accounts", "trip"),
    "POST /trips/{trip_id}/invoice": Work("Invoice generated", "Accounts", "trip"),
    "POST /trips/invoice-combined": Work("Combined invoice generated", "Accounts"),
    "POST /trips/{trip_id}/waive-invoice": Work("Invoice waived", "Accounts", "trip"),
    "POST /finance/compensation/drivers": Work("Driver payment recorded", "Accounts"),
    "POST /finance/compensation/staff": Work("Staff payment recorded", "Accounts"),
    "POST /finance/emi": Work("EMI entry added", "Accounts"),
    "PUT /finance/emi/{emi_id}": Work("EMI entry edited", "Accounts"),
    "POST /finance/recurring-payments": Work("Recurring payment added", "Accounts"),
    "PUT /finance/recurring-payments/{payment_id}": Work("Recurring payment edited", "Accounts"),
    "POST /payment-requests/{message_id}/mark-paid": Work("Payment marked as paid", "Accounts"),
    "POST /party-halt/{trip_id}/paid": Work("Customer detention marked paid", "Accounts", "trip"),
    # Approvals
    "POST /payment-requests/{message_id}/decision": Work("Payment request decided", "Approvals"),
    "PUT /maintenance-requests/{request_id}/approve": Work("Maintenance request approved", "Approvals"),
    "PUT /maintenance-requests/{request_id}/reject": Work("Maintenance request rejected", "Approvals"),
    "PUT /maintenance-requests/{request_id}/seen": Work("In-trip repair checked", "Approvals"),
    "POST /document-movements": Work("Document movement created", "Documents", field="code"),
    "PUT /document-movements/{movement_id}": Work("Document movement edited", "Documents", "dmove"),
    "DELETE /document-movements/{movement_id}": Work("Document movement deleted", "Documents", field="code"),
    "PUT /document-movements/{movement_id}/receive": Work("Documents received", "Documents", "dmove"),
    "PUT /document-movements/{movement_id}/hand-back": Work("Documents handed back", "Documents", "dmove"),
    "PUT /document-movements/{movement_id}/confirm-return": Work("Documents return confirmed", "Documents", "dmove"),
    "POST /maintenance-jobs": Work("Maintenance record created", "Maintenance", field="code"),
    "PUT /maintenance-jobs/{job_id}": Work("Maintenance record edited", "Maintenance", "mjob"),
    "PUT /maintenance-jobs/{job_id}/start": Work("Maintenance started", "Maintenance", "mjob"),
    "POST /maintenance-jobs/{job_id}/close": Work("Maintenance closed", "Maintenance", "mjob"),
    "POST /maintenance-jobs/{job_id}/send-for-approval": Work("Maintenance sent for approval", "Maintenance", "mjob"),
    "POST /maintenance-jobs/{job_id}/bill": Work("Maintenance bill entered", "Maintenance", "mjob"),
    "POST /maintenance-jobs/{job_id}/reopen": Work("Maintenance reopened", "Maintenance", "mjob"),
    "POST /maintenance-jobs/{job_id}/proofs": Work("Maintenance proof of payment added", "Maintenance", "mjob"),
    "DELETE /maintenance-jobs/{job_id}/proofs/{proof_id}": Work("Maintenance proof of payment removed", "Maintenance", "mjob"),
    "POST /maintenance-jobs/{job_id}/logs": Work("Maintenance daily note written", "Maintenance", "mjob"),
    "PUT /maintenance-jobs/{job_id}/logs/{log_id}": Work("Maintenance daily note edited", "Maintenance", "mjob"),
    "DELETE /maintenance-jobs/{job_id}": Work("Maintenance record deleted", "Maintenance", "mjob"),
    "PUT /maintenance-requests/trips/{trip_id}/no-in-trip-repair": Work("Trip marked no in-trip repair", "Maintenance", "trip"),
    "DELETE /maintenance-requests/trips/{trip_id}/no-in-trip-repair": Work("No in-trip repair mark undone", "Maintenance", "trip"),
    "PUT /maintenance-requests/trips/{trip_id}/in-trip-complete": Work("In-trip repairs marked complete", "Maintenance", "trip"),
    "POST /maintenance-requests/trips/{trip_id}/in-trip-fix": Work("In-trip expenses fixed and sent again", "Maintenance", "trip"),
    "PUT /maintenance-requests/trips/{trip_id}/no-in-trip-expenses": Work("No in-trip expenses sent for verification", "Maintenance", "trip"),
    "DELETE /maintenance-requests/trips/{trip_id}/in-trip-complete": Work("In-trip repairs complete mark undone", "Maintenance", "trip"),
    "PUT /maintenance-requests/trips/{trip_id}/in-trip-verify": Work("In-trip repairs verified", "Approvals", "trip"),
    "PUT /maintenance-requests/trips/{trip_id}/in-trip-return": Work("In-trip repairs sent back", "Approvals", "trip"),
    "PATCH /edit-approvals/{request_id}/approve": Work("Edit request approved", "Approvals"),
    "PATCH /edit-approvals/{request_id}/reject": Work("Edit request rejected", "Approvals"),
    "PUT /deletion-approvals/{req_id}/approve": Work("Deletion request approved", "Approvals"),
    "PUT /deletion-approvals/{req_id}/reject": Work("Deletion request rejected", "Approvals"),
    "PATCH /attendance/leave-requests/{request_id}/approve": Work("Leave approved", "Approvals"),
    "PATCH /attendance/leave-requests/{request_id}/reject": Work("Leave rejected", "Approvals"),
    # Maintenance
    "POST /maintenance-requests": Work("Repair request added", "Maintenance", "truck", "truck_id"),
    "PUT /maintenance-requests/{request_id}/costs": Work("Scheduled repair costs added", "Maintenance"),
    "PUT /maintenance-requests/{request_id}/resubmit": Work("Rejected repair fixed and sent back", "Maintenance"),
    "DELETE /maintenance-requests/{request_id}/scheduled": Work("Scheduled repair removed", "Maintenance"),
    "PUT /maintenance/records/{record_id}": Work("Maintenance record edited", "Maintenance", "truck", "truck_id"),
    "POST /maintenance/records/{record_id}/proofs": Work("Maintenance proof added", "Maintenance"),
    "POST /compliance-records/truck/{truck_id}/{doc_type}/renew": Work("Truck document renewed", "Maintenance", "truck"),
    "POST /compliance-records/truck/{truck_id}/{doc_type}/correct": Work("Truck document corrected", "Maintenance", "truck"),
    "POST /compliance-records/truck/{truck_id}/{doc_type}/not-applicable": Work("Truck document marked Not Applicable", "Maintenance", "truck"),
    "DELETE /compliance-records/truck/{truck_id}/{doc_type}/not-applicable": Work("Truck document made applicable again", "Maintenance", "truck"),
    "POST /vendors": Work("Vendor added", "Maintenance", field="name"),
    "PUT /vendors/{vendor_id}": Work("Vendor edited", "Maintenance", "vendor"),
    # Fuel
    "POST /maintenance/fuel-logs": Work("Fuel log added", "Fuel", "truck", "truck_id"),
    "PUT /maintenance/fuel-logs/{log_id}": Work("Fuel log edited", "Fuel", "truck", "truck_id"),
    "POST /maintenance/driver-fuel-fills/{fill_id}/add": Work("Driver's diesel fill added", "Fuel", "truck", "truck_id"),
    "PUT /maintenance/driver-fuel-fills/{fill_id}": Work("Driver's diesel fill edited", "Fuel", "truck", "truck_id"),
    "POST /maintenance/driver-adblue-fills/{fill_id}/add": Work("Driver's AdBlue fill added", "Fuel", "truck", "truck_id"),
    "PUT /maintenance/driver-adblue-fills/{fill_id}": Work("Driver's AdBlue fill edited", "Fuel", "truck", "truck_id"),
    "POST /maintenance/adblue-logs": Work("AdBlue log added", "Fuel", "truck", "truck_id"),
    "PUT /maintenance/adblue-logs/{log_id}": Work("AdBlue log edited", "Fuel", "truck", "truck_id"),
    # Tyres
    "POST /tyre-inventory": Work("Tyre added", "Tyres", field="tyre_number"),
    "PUT /tyre-inventory/{tyre_id}": Work("Tyre edited", "Tyres", "tyre"),
    "POST /tyre-fitment": Work("Tyre fitted", "Tyres", "truck", "truck_id"),
    "PATCH /tyre-fitment/{fitment_id}/remove": Work("Tyre removed", "Tyres", "truck", "truck_id"),
    "POST /tyre-fitment/remove-bulk": Work("Tyres removed", "Tyres"),
    "POST /tyre-fitment/swap": Work("Tyres swapped", "Tyres"),
    "POST /tyre-inventory/{tyre_id}/flag-retread": Work("Tyre sent for retreading", "Tyres", "tyre"),
    "POST /tyre-inventory/{tyre_id}/move-to-inventory": Work("Tyre retreaded", "Tyres", "tyre"),
    "POST /tyre-inventory/{tyre_id}/flag-discard": Work("Tyre discarded", "Tyres", "tyre"),
    # Audit
    "POST /trips/{trip_id}/recheck-verify": Work("Trip audited and verified", "Audit", "trip"),
    "POST /trips/{trip_id}/recheck-flag": Work("Trip flagged by audit", "Audit", "trip"),
    "POST /trips/{trip_id}/recheck-undo-verify": Work("Audit verification undone", "Audit", "trip"),
    "POST /trips/{trip_id}/recheck-return": Work("Trip returned for review", "Audit", "trip"),
    "POST /trips/{trip_id}/request-reverification": Work("Trip sent for re-verification", "Audit", "trip"),
    "POST /trips/{trip_id}/flag": Work("Trip flagged", "Audit", "trip"),
}

# Save-type routes that are not work: housekeeping, settings, chat, notes, one's
# own attendance and leave, marking things as read, deletions and restores.
NOT_WORK = frozenset({
    "POST /snap/links", "POST /snap/links/{link_id}/end",
    "POST /snap/open", "POST /snap/papers", "PUT /snap/papers/{paper_id}/image", "DELETE /snap/papers/{paper_id}", "POST /snap/end",
    "POST /mcp",
    "POST /oauth/authorize",
    "POST /oauth/register",
    "POST /oauth/revoke",
    "POST /oauth/token",
    "POST /activity/batch",
    "POST /attendance/drivers/late-entry-log",
    "POST /attendance/drivers/remarks",
    "DELETE /attendance/drivers/remarks/{remark_id}",
    "PUT /attendance/drivers/remarks/{remark_id}",
    "POST /attendance/holidays",
    "DELETE /attendance/holidays/{holiday_id}",
    "POST /attendance/leave-requests",
    "POST /attendance/staff",
    "POST /attendance/staff/close-shift",
    "POST /attendance/staff/resume-shift",
    "POST /attendance/staff/self-mark",
    "PUT /attendance/staff/{record_id}",
    "POST /auth/lockouts/reset",
    "POST /auth/login",
    "POST /driver-app/fuel",
    "POST /driver-app/attendance/today",
    "POST /maintenance/driver-fuel-fills/{fill_id}/dismiss",
    "POST /maintenance/driver-adblue-fills/{fill_id}/dismiss",
    "POST /driver-app/adblue",
    "POST /driver-app/trips/{trip_id}/start", "POST /driver-app/trips/{trip_id}/complete", "POST /driver-app/trips/{trip_id}/expenses", "DELETE /driver-app/trips/{trip_id}/expenses/{entry_id}", "PUT /driver-app/trips/{trip_id}/expenses/{entry_id}",
    "POST /driver-app/login",
    "POST /driver-app/logout",
    "POST /driver-app/refresh",
    "POST /auth/logout",
    "POST /auth/refresh",
    "POST /branches",
    "DELETE /branches/{branch_id}",
    "PUT /branches/{branch_id}",
    "PUT /celebrations/festivals",
    "PUT /celebrations/messages",
    "PUT /celebrations/switch",
    "PUT /id-forge/company",
    "DELETE /cfs-yard/{entry_id}",
    "DELETE /cfs-yard/{entry_id}/permanent",
    "POST /cfs-yard/{entry_id}/restore",
    "POST /chat/conversations/direct",
    "POST /chat/conversations/group",
    "PATCH /chat/conversations/{conversation_id}",
    "POST /chat/conversations/{conversation_id}/attachment",
    "POST /chat/conversations/{conversation_id}/members",
    "DELETE /chat/conversations/{conversation_id}/members/{staff_id}",
    "POST /chat/conversations/{conversation_id}/messages",
    "POST /chat/conversations/{conversation_id}/mute",
    "DELETE /chat/conversations/{conversation_id}/photo",
    "POST /chat/conversations/{conversation_id}/photo",
    "POST /chat/conversations/{conversation_id}/read",
    "POST /chat/conversations/{conversation_id}/typing",
    "POST /chat/conversations/{conversation_id}/voice",
    "DELETE /chat/messages/{message_id}",
    "PATCH /chat/messages/{message_id}",
    "PUT /chat/messages/{message_id}/reaction",
    "POST /customers/routes/{dest_id}/distance",   # Assign Trip: a route's km (a lookup, saved on the route)
    "POST /trips/after-outstation-km",              # Assign Trip: the empty run after an Outstation trip (a lookup)
    # AI form filling reads and offers; saving the form is the work.
    "POST /ai-fill/bookings",
    "POST /ai-fill/bookings/{read_id}/match",
    "POST /ai-fill/bookings/{read_id}/booked",
    "POST /ai-fill/bookings/{read_id}/rest/check",
    "POST /ai-fill/bookings/{read_id}/drop",
    "POST /ai-fill/sheets/{trip_id}",
    "POST /ai-fill/sheets",
    "POST /ai-fill/sheets/reads/{read_id}/match",
    "POST /ai-fill/invoices/{trip_id}",
    # Asking the assistant only looks things up. What it saves goes through the ERP's own
    # endpoint, which is counted as the Admin's work there.
    "POST /ai-chat/turn",
    "POST /ai-chat/tool",
    "POST /ai-chat/changes/{change_id}/save",
    "POST /trips/empty-run-km",                     # Assign Trip: a Return Load's empty run (a lookup)
    "POST /pl-summary/journeys/{trip_id}/measure",  # Journey Profitability: a route's one-way km (a lookup)
    "POST /customers/route-distance",   # a distance lookup (Calculate / Pick on map); the route save is the work
    "POST /cfs-yard/{entry_id}/pin-label",   # Our Facilities: names an old pin once (a lookup)
    "POST /cfs-yard/distance",          # Assign Trip: km between two pinned CFS / yards (a lookup)
    "DELETE /party-halt/{trip_id}/paid",
    "POST /chat/messages/{message_id}/payment-status",
    "POST /chat/owner-view/change-password",
    "POST /chat/owner-view/lock",
    "POST /chat/owner-view/unlock",
    "POST /compliance-records/truck/{truck_id}/{doc_type}/undo-renewal",
    "DELETE /customers/{customer_id}",
    "DELETE /customers/{customer_id}/destinations/{dest_id}",
    "DELETE /customers/{customer_id}/final-pricing/{pricing_id}",
    "POST /customers/{customer_id}/origins",
    "DELETE /customers/{customer_id}/origins/{origin_id}",
    "DELETE /customers/{customer_id}/permanent",
    "DELETE /customers/{customer_id}/pricing/{price_id}",
    "POST /customers/{customer_id}/restore",
    "PUT /default-batta-rates",
    "POST /deletion-approvals",
    "POST /deletion-approvals/mine/mark-seen",
    "POST /drivers",
    "DELETE /drivers/assignments/{driver_id_str}",
    "DELETE /drivers/{driver_id}",
    "PUT /drivers/{driver_id}",
    "DELETE /drivers/{driver_id}/permanent",
    "POST /drivers/{driver_id}/restore",
    "POST /edit-approvals",
    "POST /edit-approvals/mine/mark-seen",
    "DELETE /edit-approvals/{request_id}",
    "POST /events",
    "DELETE /events/{event_id}",
    "POST /events/{event_id}/complete",
    "DELETE /files/{entity}/{entity_id}/{field}",
    "POST /files/{entity}/{entity_id}/{field}",
    "DELETE /finance/compensation/{tx_id}",
    "DELETE /finance/emi/{emi_id}",
    "DELETE /finance/recurring-payments/{payment_id}",
    "POST /maintenance-categories",
    "DELETE /maintenance-categories/{category_id}",
    "PUT /maintenance-categories/{category_id}",
    "POST /maintenance-categories/{category_id}/repairs",
    "DELETE /maintenance-categories/{category_id}/repairs/{repair_id}",
    "PUT /maintenance-categories/{category_id}/repairs/{repair_id}",
    "POST /maintenance-requests/mine/mark-seen",
    "POST /maintenance-requests/{request_id}/proofs",
    "DELETE /maintenance/adblue-logs/{log_id}",
    "POST /maintenance/adblue-manufacturers",
    "DELETE /maintenance/adblue-manufacturers/{manufacturer_id}",
    "PUT /maintenance/adblue-manufacturers/{manufacturer_id}",
    "PUT /maintenance/fuel-base-config",
    "DELETE /maintenance/fuel-logs/{log_id}",
    "DELETE /maintenance/records/{record_id}",
    "DELETE /maintenance/records/{record_id}/proofs/{proof_id}",
    "POST /notes",
    "DELETE /notes/{note_id}",
    "PATCH /notes/{note_id}",
    "POST /notices",
    "PATCH /notices/{notice_id}",
    "DELETE /notices/{notice_id}",
    "PUT /notices/{notice_id}/pin",
    "POST /notices/{notice_id}/images",
    "DELETE /notices/{notice_id}/images/{image_id}",
    "PUT /notices/{notice_id}/reactions",
    "POST /notices/seen",
    "POST /notifications/read-all",
    "POST /notifications/bell-hidden",
    "POST /notifications/document-expiry/seen",
    "POST /notifications/{notification_id}/read",
    "POST /repair-types",
    "DELETE /repair-types/{repair_type_id}",
    "PUT /repair-types/{repair_type_id}",
    "POST /room-summon",
    "PUT /running-cost/cost-per-km",
    "PUT /running-cost/state",
    "POST /sac-codes",
    "DELETE /sac-codes/{sac_code_id}",
    "PUT /sac-codes/{sac_code_id}",
    "PATCH /sac-codes/{sac_code_id}/auto-populate",
    "PATCH /sac-codes/{sac_code_id}/link-expense",
    "PUT /settings/attendance-mandatory",
    "PUT /settings/auto-close-enabled",
    "PUT /settings/device-lock",
    "POST /settings/device-lock/reset-all",
    "PUT /settings/driver-advance-max",
    "PUT /settings/max-shift-hours",
    "POST /staff",
    "DELETE /staff/{staff_id}",
    "PUT /staff/{staff_id}",
    "POST /staff/{staff_id}/force-logout",
    "POST /staff/{staff_id}/freeze",
    "DELETE /staff/{staff_id}/permanent",
    "POST /staff/{staff_id}/reset-device",
    "POST /staff/{staff_id}/restore",
    "POST /staff/{staff_id}/unfreeze",
    "POST /todos",
    "DELETE /todos/completed",
    "DELETE /todos/{todo_id}",
    "PATCH /todos/{todo_id}",
    "PUT /trip-expense-rates",
    "DELETE /trips/{trip_id}",
    "DELETE /trips/{trip_id}/permanent",
    "POST /trips/{trip_id}/restore",
    "POST /trips/{trip_id}/sheet/km-check",
    "POST /trips/{trip_id}/unmark-sheet",
    "POST /trucks",
    "PUT /trucks/base-tyre-cost",
    "PUT /trucks/run-config",
    "DELETE /trucks/{truck_id}",
    "PUT /trucks/{truck_id}",
    "POST /trucks/{truck_id}/branch-change",
    "POST /trucks/{truck_id}/odometer-correction",
    "DELETE /trucks/{truck_id}/permanent",
    "POST /trucks/{truck_id}/restore",
    "POST /trucks/{truck_id}/sell",
    "DELETE /tyre-inventory/{tyre_id}",
    "DELETE /tyre-inventory/{tyre_id}/permanent",
    "DELETE /tyre-inventory/{tyre_id}/proof",
    "POST /tyre-inventory/{tyre_id}/proof",
    "POST /tyre-inventory/{tyre_id}/restore",
    "POST /tyre-inventory/{tyre_id}/restore-from-discard",
    "DELETE /tyre-inventory/{tyre_id}/retreads/{event_id}/proof",
    "POST /tyre-inventory/{tyre_id}/retreads/{event_id}/proof",
    "PUT /tyre-layout-type-config",
    "PUT /tyre-range-config",
    "DELETE /tyre-range-config/{tyre_type}",
    "POST /tyre-remark-presets",
    "DELETE /tyre-remark-presets/{preset_id}",
    "POST /usage/heartbeat",
    "POST /vendor-categories",
    "POST /remembered/{name}",
    "DELETE /remembered/{name}/{entry_id}",
    "DELETE /vendor-categories/{vendor_category_id}",
    "DELETE /vendors/{vendor_id}",
    "DELETE /vendors/{vendor_id}/permanent",
    "POST /vendors/{vendor_id}/restore",
})

# Activity Log names for the saves above that aren't Staff Work Report work, so
# every save in the log has a plain name, not "Saved changes in Trips".
# tests/test_work_report.py checks every NOT_WORK route is here (or in NEVER_LOGGED).
NOT_WORK_NAMES = {
    "POST /snap/links": "Phone connected for trip papers (QR code shown)",
    "POST /snap/links/{link_id}/end": "Phone for trip papers disconnected",
    "POST /maintenance/driver-fuel-fills/{fill_id}/dismiss": "Driver's diesel fill set aside",
    "POST /maintenance/driver-adblue-fills/{fill_id}/dismiss": "Driver's AdBlue fill set aside",
    "POST /attendance/drivers/late-entry-log": "Late attendance entry logged",
    "POST /attendance/drivers/remarks": "Driver attendance remark added",
    "DELETE /attendance/drivers/remarks/{remark_id}": "Driver attendance remark deleted",
    "PUT /attendance/drivers/remarks/{remark_id}": "Driver attendance remark edited",
    "POST /attendance/holidays": "Holiday added",
    "DELETE /attendance/holidays/{holiday_id}": "Holiday deleted",
    "POST /attendance/leave-requests": "Leave requested",
    "POST /attendance/staff": "Staff attendance marked",
    "POST /attendance/staff/close-shift": "Shift closed",
    "POST /attendance/staff/resume-shift": "Shift resumed",
    "POST /attendance/staff/self-mark": "Own attendance marked",
    "PUT /attendance/staff/{record_id}": "Staff attendance updated",
    "POST /auth/lockouts/reset": "Login lockout cleared",
    "POST /branches": "Branch added",
    "DELETE /branches/{branch_id}": "Branch deleted",
    "PUT /branches/{branch_id}": "Branch edited",
    "PUT /celebrations/festivals": "Celebration days saved",
    "PUT /celebrations/messages": "Celebration messages saved",
    "PUT /celebrations/switch": "Celebrations turned on/off",
    "PUT /id-forge/company": "ID card company details saved",
    "POST /cfs-yard/distance": "Distance between facilities looked up",
    "DELETE /cfs-yard/{entry_id}": "Facility deleted",
    "DELETE /cfs-yard/{entry_id}/permanent": "Facility permanently deleted",
    "POST /cfs-yard/{entry_id}/pin-label": "Facility map pin named",
    "POST /cfs-yard/{entry_id}/restore": "Facility restored",
    "POST /chat/conversations/direct": "Chat opened",
    "POST /chat/conversations/group": "Chat group created",
    "PATCH /chat/conversations/{conversation_id}": "Chat group renamed",
    "POST /chat/conversations/{conversation_id}/attachment": "File sent in chat",
    "POST /chat/conversations/{conversation_id}/members": "Chat group members added",
    "DELETE /chat/conversations/{conversation_id}/members/{staff_id}": "Chat group member removed",
    "POST /chat/conversations/{conversation_id}/messages": "Chat message sent",
    "POST /chat/conversations/{conversation_id}/mute": "Chat muted/unmuted",
    "DELETE /chat/conversations/{conversation_id}/photo": "Chat group photo removed",
    "POST /chat/conversations/{conversation_id}/photo": "Chat group photo changed",
    "POST /chat/conversations/{conversation_id}/read": "Chat read",
    "POST /chat/conversations/{conversation_id}/typing": "Typing in chat",
    "POST /chat/conversations/{conversation_id}/voice": "Voice message sent",
    "DELETE /chat/messages/{message_id}": "Chat message deleted",
    "PATCH /chat/messages/{message_id}": "Chat message edited",
    "POST /chat/messages/{message_id}/payment-status": "Payment request status changed",
    "PUT /chat/messages/{message_id}/reaction": "Reacted to a chat message",
    "POST /chat/owner-view/change-password": "Owner View password changed",
    "POST /chat/owner-view/lock": "Owner View locked",
    "POST /chat/owner-view/unlock": "Owner View unlocked",
    "POST /compliance-records/truck/{truck_id}/{doc_type}/undo-renewal": "Document renewal undone",
    "POST /customers/route-distance": "Route distance looked up",
    "POST /customers/routes/{dest_id}/distance": "Route km measured",
    "DELETE /customers/{customer_id}": "Customer deleted",
    "DELETE /customers/{customer_id}/destinations/{dest_id}": "Customer route deleted",
    "DELETE /customers/{customer_id}/final-pricing/{pricing_id}": "Final pricing deleted",
    "POST /customers/{customer_id}/origins": "Customer origin added",
    "DELETE /customers/{customer_id}/origins/{origin_id}": "Customer origin deleted",
    "DELETE /customers/{customer_id}/permanent": "Customer permanently deleted",
    "DELETE /customers/{customer_id}/pricing/{price_id}": "Pricing deleted",
    "POST /customers/{customer_id}/restore": "Customer restored",
    "PUT /default-batta-rates": "Default batta saved",
    "POST /deletion-approvals": "Deletion requested",
    "POST /deletion-approvals/mine/mark-seen": "Deletion request replies seen",
    "POST /drivers": "Driver added",
    "DELETE /drivers/assignments/{driver_id_str}": "Driver unassigned from truck",
    "DELETE /drivers/{driver_id}": "Driver deleted",
    "PUT /drivers/{driver_id}": "Driver edited",
    "DELETE /drivers/{driver_id}/permanent": "Driver permanently deleted",
    "POST /drivers/{driver_id}/restore": "Driver restored",
    "POST /edit-approvals": "Edit requested",
    "POST /edit-approvals/mine/mark-seen": "Edit request replies seen",
    "DELETE /edit-approvals/{request_id}": "Edit request withdrawn",
    "POST /events": "Meeting scheduled",
    "DELETE /events/{event_id}": "Meeting cancelled",
    "POST /events/{event_id}/complete": "Meeting marked done",
    "DELETE /files/{entity}/{entity_id}/{field}": "Document removed",
    "POST /files/{entity}/{entity_id}/{field}": "Document uploaded",
    "DELETE /finance/compensation/{tx_id}": "Compensation entry deleted",
    "DELETE /finance/emi/{emi_id}": "EMI deleted",
    "DELETE /finance/recurring-payments/{payment_id}": "Recurring payment deleted",
    "POST /maintenance-categories": "Maintenance type added",
    "DELETE /maintenance-categories/{category_id}": "Maintenance type deleted",
    "PUT /maintenance-categories/{category_id}": "Maintenance type edited",
    "POST /maintenance-categories/{category_id}/repairs": "Repair added to a maintenance type",
    "DELETE /maintenance-categories/{category_id}/repairs/{repair_id}": "Repair removed from a maintenance type",
    "PUT /maintenance-categories/{category_id}/repairs/{repair_id}": "Repair in a maintenance type edited",
    "POST /maintenance-requests/mine/mark-seen": "Maintenance request replies seen",
    "POST /maintenance-requests/{request_id}/proofs": "Maintenance request proof uploaded",
    "DELETE /maintenance/adblue-logs/{log_id}": "AdBlue log deleted",
    "POST /maintenance/adblue-manufacturers": "AdBlue manufacturer added",
    "DELETE /maintenance/adblue-manufacturers/{manufacturer_id}": "AdBlue manufacturer deleted",
    "PUT /maintenance/adblue-manufacturers/{manufacturer_id}": "AdBlue manufacturer edited",
    "PUT /maintenance/fuel-base-config": "Fuel base settings saved",
    "DELETE /maintenance/fuel-logs/{log_id}": "Fuel log deleted",
    "DELETE /maintenance/records/{record_id}": "Maintenance record deleted",
    "DELETE /maintenance/records/{record_id}/proofs/{proof_id}": "Maintenance proof removed",
    "POST /notes": "Note created",
    "DELETE /notes/{note_id}": "Note deleted",
    "PATCH /notes/{note_id}": "Note edited",
    "POST /notices": "Notice posted",
    "POST /notices/seen": "Notices seen",
    "DELETE /notices/{notice_id}": "Notice deleted",
    "PATCH /notices/{notice_id}": "Notice edited",
    "POST /notices/{notice_id}/images": "Notice image added",
    "DELETE /notices/{notice_id}/images/{image_id}": "Notice image removed",
    "PUT /notices/{notice_id}/pin": "Notice pinned/unpinned",
    "PUT /notices/{notice_id}/reactions": "Reacted to a notice",
    "POST /notifications/bell-hidden": "Notifications cleared from the bell",
    "POST /notifications/document-expiry/seen": "Documents Expiring pop-up closed",
    "POST /notifications/read-all": "All notifications marked read",
    "POST /notifications/{notification_id}/read": "Notification opened",
    "DELETE /party-halt/{trip_id}/paid": "Party halt paid mark undone",
    "POST /pl-summary/journeys/{trip_id}/measure": "Journey route km measured",
    "POST /repair-types": "Repair type added",
    "DELETE /repair-types/{repair_type_id}": "Repair type deleted",
    "PUT /repair-types/{repair_type_id}": "Repair type edited",
    "POST /room-summon": "Invite sent",
    "PUT /running-cost/cost-per-km": "Running cost figure saved",
    "PUT /running-cost/state": "Running Cost Calculator settings saved",
    "POST /sac-codes": "SAC code added",
    "DELETE /sac-codes/{sac_code_id}": "SAC code deleted",
    "PUT /sac-codes/{sac_code_id}": "SAC code edited",
    "PATCH /sac-codes/{sac_code_id}/auto-populate": "SAC code auto-fill changed",
    "PATCH /sac-codes/{sac_code_id}/link-expense": "SAC code linked to an expense",
    "PUT /settings/attendance-mandatory": "Attendance-required setting changed",
    "PUT /settings/auto-close-enabled": "Shift auto-close setting changed",
    "PUT /settings/device-lock": "Device lock setting changed",
    "POST /settings/device-lock/reset-all": "All device locks reset",
    "PUT /settings/driver-advance-max": "Driver advance limit changed",
    "PUT /settings/max-shift-hours": "Maximum shift hours changed",
    "POST /staff": "Staff added",
    "DELETE /staff/{staff_id}": "Staff deleted",
    "PUT /staff/{staff_id}": "Staff edited",
    "POST /staff/{staff_id}/force-logout": "Staff logged out by Admin",
    "POST /staff/{staff_id}/freeze": "Staff login frozen",
    "DELETE /staff/{staff_id}/permanent": "Staff permanently deleted",
    "POST /staff/{staff_id}/reset-device": "Staff device lock reset",
    "POST /staff/{staff_id}/restore": "Staff restored",
    "POST /staff/{staff_id}/unfreeze": "Staff login unfrozen",
    "POST /todos": "To-do added",
    "DELETE /todos/completed": "Done to-dos cleared",
    "DELETE /todos/{todo_id}": "To-do deleted",
    "PATCH /todos/{todo_id}": "To-do updated",
    "PUT /trip-expense-rates": "Trip expense rates saved",
    "POST /trips/after-outstation-km": "Empty run after an Outstation trip looked up",
    "POST /trips/empty-run-km": "Empty run looked up",
    "POST /ai-fill/bookings": "Booking message read with AI",
    "POST /ai-fill/bookings/{read_id}/match": "Booking message matched to records",
    "POST /ai-fill/bookings/{read_id}/booked": "Booking message's trip counted",
    "POST /ai-fill/bookings/{read_id}/rest/check": "Rest of a booking message checked",
    "POST /ai-fill/bookings/{read_id}/drop": "Booking message taken off the list",
    "POST /ai-fill/sheets/{trip_id}": "Trip sheet photos read with AI",
    "POST /ai-fill/sheets": "Trip sheet and bills read with AI",
    "POST /ai-fill/sheets/reads/{read_id}/match": "Trip sheet reading matched to its trip",
    "POST /ai-fill/invoices/{trip_id}": "Invoice services chosen by AI",
    "POST /ai-chat/turn": "Assistant asked",
    "POST /ai-chat/tool": "Assistant looked something up",
    "POST /ai-chat/changes/{change_id}/save": "Saved a change from the assistant",
    "DELETE /trips/{trip_id}": "Trip deleted",
    "DELETE /trips/{trip_id}/permanent": "Trip permanently deleted",
    "POST /trips/{trip_id}/restore": "Trip restored",
    "POST /trips/{trip_id}/sheet/km-check": "Trip sheet km checked",
    "POST /trips/{trip_id}/unmark-sheet": "Trip sheet marked not received",
    "POST /trucks": "Truck added",
    "PUT /trucks/base-tyre-cost": "Base tyre cost saved",
    "PUT /trucks/run-config": "Truck run settings saved",
    "DELETE /trucks/{truck_id}": "Truck deleted",
    "PUT /trucks/{truck_id}": "Truck edited",
    "POST /trucks/{truck_id}/branch-change": "Truck branch changed",
    "POST /trucks/{truck_id}/odometer-correction": "Odometer corrected",
    "DELETE /trucks/{truck_id}/permanent": "Truck permanently deleted",
    "POST /trucks/{truck_id}/restore": "Truck restored",
    "POST /trucks/{truck_id}/sell": "Truck marked sold",
    "DELETE /tyre-inventory/{tyre_id}": "Tyre deleted",
    "DELETE /tyre-inventory/{tyre_id}/permanent": "Tyre permanently deleted",
    "DELETE /tyre-inventory/{tyre_id}/proof": "Tyre proof removed",
    "POST /tyre-inventory/{tyre_id}/proof": "Tyre proof uploaded",
    "POST /tyre-inventory/{tyre_id}/restore": "Tyre restored",
    "POST /tyre-inventory/{tyre_id}/restore-from-discard": "Discarded tyre brought back",
    "DELETE /tyre-inventory/{tyre_id}/retreads/{event_id}/proof": "Retread proof removed",
    "POST /tyre-inventory/{tyre_id}/retreads/{event_id}/proof": "Retread proof uploaded",
    "PUT /tyre-layout-type-config": "Tyre quantity settings saved",
    "PUT /tyre-range-config": "Tyre range settings saved",
    "DELETE /tyre-range-config/{tyre_type}": "Tyre type removed from range settings",
    "POST /tyre-remark-presets": "Tyre remark preset added",
    "DELETE /tyre-remark-presets/{preset_id}": "Tyre remark preset deleted",
    "POST /vendor-categories": "Vendor category added",
    "POST /remembered/{name}": "Drop-down entry saved",
    "DELETE /remembered/{name}/{entry_id}": "Drop-down entry removed",
    "DELETE /vendor-categories/{vendor_category_id}": "Vendor category deleted",
    "DELETE /vendors/{vendor_id}": "Vendor deleted",
    "DELETE /vendors/{vendor_id}/permanent": "Vendor permanently deleted",
    "POST /vendors/{vendor_id}/restore": "Vendor restored",
}
# Never written to the Activity Log as a named save (the middleware skips the
# first two; login/logout are their own kinds), so they need no name.
NEVER_LOGGED = frozenset({"POST /activity/batch", "POST /usage/heartbeat", "POST /auth/login", "POST /auth/logout",
                          "POST /auth/refresh", "POST /driver-app/login", "POST /driver-app/logout",
                          "POST /driver-app/refresh",
                          # A phone with a trip's QR code has no login to log.
                          "POST /snap/open", "POST /snap/papers", "PUT /snap/papers/{paper_id}/image", "DELETE /snap/papers/{paper_id}", "POST /snap/end",
                          # The Claude connector keeps its own record in audit_logs.
                          "POST /mcp", "POST /oauth/authorize", "POST /oauth/register", "POST /oauth/revoke", "POST /oauth/token",
                          # Driver-app tokens never reach the activity tracker.
                          "POST /driver-app/fuel", "POST /driver-app/adblue", "POST /driver-app/attendance/today",
                          "POST /driver-app/trips/{trip_id}/start", "POST /driver-app/trips/{trip_id}/complete", "POST /driver-app/trips/{trip_id}/expenses", "DELETE /driver-app/trips/{trip_id}/expenses/{entry_id}", "PUT /driver-app/trips/{trip_id}/expenses/{entry_id}"})

_LOOKUPS = {
    "trip": (models.Trip, models.Trip.trip_id, "trip_id"),
    "truck": (models.Truck, models.Truck.registration_number, "truck_id"),
    "tyre": (models.TyreInventory, models.TyreInventory.tyre_number, "tyre_id"),
    "customer": (models.Customer, models.Customer.name, "customer_id"),
    "vendor": (models.Vendor, models.Vendor.name, "vendor_id"),
    # Maintenance Hub records: their number, shown as MNT-0002 (_FORMAT).
    "dmove": (models.DocumentMovement, models.DocumentMovement.id, "movement_id"),
    "mjob": (models.MaintenanceJob, func.coalesce(models.MaintenanceJob.code_no, models.MaintenanceJob.id), "job_id"),
}
_FORMAT = {"mjob": lambda v: f"MNT-{int(v):04d}", "dmove": lambda v: f"DM-{int(v):04d}"}
_ROUTE_TEMPLATES = {re.sub(r"\{[^}]+\}", "{id}", k.split(" ", 1)[1]): k for k in WORK}
# (method, "/trips/{id}/reject-sheet") -> "Trip sheet rejected": the Activity Log's name for an event.
_ALL_NAMES = {**NOT_WORK_NAMES, **{k: w.label for k, w in WORK.items()}}
_ACTION_NAMES = {(k.split(" ", 1)[0], re.sub(r"\{[^}]+\}", "{id}", k.split(" ", 1)[1])): name for k, name in _ALL_NAMES.items()}
# Routes with a text part (/files/{entity}/…, /compliance-records/…/{doc_type}/…) are
# logged with that text kept ("/files/staff/{id}/aadhar"), so they're matched by pattern.
_ACTION_PATTERNS = [
    (k.split(" ", 1)[0], re.compile("^" + re.sub(r"\\{[^}]+\\}", "[^/]+", re.escape(k.split(" ", 1)[1])) + "$"), name)
    for k, name in _ALL_NAMES.items() if re.search(r"\{\w*(entity|field|doc_type|_str|tyre_type)\w*\}", k)
]
# A save that also does a second piece of work when a query flag is on.
EXTRA_WORK = {
    ("POST /maintenance-requests", "complete"): Work("In-trip repairs marked complete", "Maintenance"),
}


def action_name(method: str | None, route: str | None) -> str | None:
    """The plain name of a logged save/delete ("Trip sheet rejected"), or None."""
    if not method or not route:
        return None
    return _action_name(method.upper(), route.split("?")[0])


@lru_cache(maxsize=4096)
def _action_name(method: str, route: str) -> str | None:
    name = _ACTION_NAMES.get((method, route))
    if name is None:
        name = next((n for m, rx, n in _ACTION_PATTERNS if m == method and rx.match(route)), None)
    return name


def extra_work(key: str, query: dict) -> list[tuple[str, Work]]:
    """Second pieces of work done by the same request (e.g. Add & Mark as Complete)."""
    return [(f"{key}?{flag}", w) for (k, flag), w in EXTRA_WORK.items()
            if k == key and str(query.get(flag, "")).lower() in ("1", "true", "yes")]


def entry_for(method: str, route) -> tuple[str, Work] | None:
    """The WORK entry for a request. `route` is the matched route on the request's scope."""
    path = getattr(route, "path", None)
    key = f"{method} {path}"
    return (key, WORK[key]) if key in WORK else None


def work_row(key: str, work: Work, params: dict, body: bytes | None, user: tuple, now: datetime) -> dict:
    """One work_items row, not yet resolved to a record's name."""
    user_key, user_name, _, role = user
    value = None
    if work.field and body:
        try:
            value = json.loads(body).get(work.field)
        except (ValueError, AttributeError):
            value = None
    elif work.rec:
        value = params.get(_LOOKUPS[work.rec][2])
    return {
        "day": now.replace(tzinfo=timezone.utc).astimezone(IST).date(), "created_at": now,
        "user_key": user_key, "user_name": user_name, "role": (role or "")[:60] or None,
        "work": work.label, "work_group": work.group, "route": key[:200], "record": value, "lookup": work.rec,
    }


def resolve_records(db: Session, rows: list[dict]) -> list[dict]:
    """Ids to names ("1177" → "TRP-1177"), done at write time because the record
    may be gone by the time anyone reads the report."""
    out = []
    for row in rows:
        row = dict(row)
        kind, value = row.pop("lookup"), row["record"]
        if kind and value is not None:
            model, column, _ = _LOOKUPS[kind]
            try:
                value = db.query(column).filter(model.id == int(value)).scalar()
                if value is not None and kind in _FORMAT:
                    value = _FORMAT[kind](value)
            except (TypeError, ValueError):
                value = None
        row["record"] = str(value)[:100] if value not in (None, "") else None
        out.append(row)
    return out


# ---------------------------------------------------------------------------
# One day, one employee
# ---------------------------------------------------------------------------

def _now_ist() -> datetime:
    return datetime.now(IST)


def _clock(value: str | None) -> datetime | None:
    try:
        return datetime.strptime(value, "%I:%M %p") if value else None
    except ValueError:
        return None


def _bounds_utc(day: date) -> tuple[datetime, datetime]:
    start = datetime(day.year, day.month, day.day, tzinfo=IST).astimezone(timezone.utc).replace(tzinfo=None)
    return start, start + timedelta(days=1)


def _duration(minutes: int) -> str:
    return f"{minutes // 60}h {minutes % 60:02d}m"


def _time(dt: datetime) -> str:
    return dt.strftime("%I:%M %p")


def _ist(dt: datetime) -> datetime:
    return dt.replace(tzinfo=timezone.utc).astimezone(IST).replace(tzinfo=None)


def merge_repeats(items: list) -> list:
    """Saving one record again and again within REPEAT_WINDOW counts once.
    Items with no record name (older days) can't be told apart, so all stay."""
    kept, last_seen = [], {}
    for item in sorted(items, key=lambda i: i.created_at):
        key = (item.work, item.record)
        seen = last_seen.get(key)
        last_seen[key] = item.created_at
        if item.record and seen and item.created_at - seen <= REPEAT_WINDOW:
            continue
        kept.append(item)
    return kept


def quiet_gaps(times: list[datetime], shift_start: datetime | None, shift_end: datetime | None) -> list[dict]:
    """Stretches of QUIET_GAP_MINUTES or more inside the shift with no recorded work."""
    if not shift_start or not shift_end or shift_end <= shift_start:
        return []
    inside = sorted(t for t in times if shift_start <= t <= shift_end)
    points = [shift_start, *inside, shift_end]
    gaps = []
    for a, b in zip(points, points[1:]):
        minutes = int((b - a).total_seconds() // 60)
        if minutes >= QUIET_GAP_MINUTES:
            gaps.append({"from": _time(a), "to": _time(b), "minutes": minutes})
    return gaps


def summary_text(p: dict) -> str:
    name, count = p["name"], p["work_count"]
    top = p["work_done"][0] if p["work_done"] else None
    done = (f"They completed {count} work item{'' if count == 1 else 's'}, mostly {top['work'].lower()} ({top['count']})."
            if top else "No work was recorded.")
    if p["status"] == "On Leave":
        return f"{name} was on leave." + ("" if not count else f" {done}")
    if p["status"] == "Absent":
        return f"{name} was marked absent." + ("" if not count else f" {done}")
    if p["marked_minutes"] is None:
        opening = f"{name} did not mark attendance" if not p["shift_in"] else f"{name} started at {p['shift_in']} and did not close the shift"
        return f"{opening}. Active in the software for {_duration(p['active_minutes'])}. {done}"
    pct = round(p["active_minutes"] / p["marked_minutes"] * 100) if p["marked_minutes"] else 0
    text = (f"{name} marked {_duration(p['marked_minutes'])} ({p['shift_in']} to {p['shift_out'] or 'now'}) and was active "
            f"in the software for {_duration(p['active_minutes'])} ({pct}%). {done}")
    gaps = p["gaps"]
    if gaps:
        longest = _duration(max(g["minutes"] for g in gaps))
        text += f" There {'was 1 quiet gap' if len(gaps) == 1 else f'were {len(gaps)} quiet gaps'} of 1 hour or more; the longest was {longest}."
    return text


def _day_rows(db: Session, day: date, now: datetime) -> list[dict]:
    """Every employee's attendance and active time for a day, worked out from the live tables."""
    start, end = _bounds_utc(day)
    staff = (db.query(models.Staff)
             .filter(models.Staff.deleted_at.is_(None))
             .filter((models.Staff.date_of_joining.is_(None)) | (models.Staff.date_of_joining <= day)).all())
    attendance = {a.staff_id: a for a in db.query(models.StaffAttendance).filter(models.StaffAttendance.date == day)}
    active = dict(db.query(models.UsageSession.staff_id, func.sum(models.UsageSession.total_active_seconds))
                  .filter(models.UsageSession.login_at >= start, models.UsageSession.login_at < end)
                  .group_by(models.UsageSession.staff_id).all())
    rows = []
    for s in staff:
        a = attendance.get(s.id)
        rows.append({
            "day": day, "user_key": str(s.id), "user_name": s.name, "role": s.software_designation,
            "status": a.status if a else "Not Marked", "check_in": a.check_in_time if a else None,
            "check_out": a.check_out_time if a else None, "active_seconds": int(active.get(s.id) or 0),
        })
    return rows


def save_day(db: Session, day: date, now: datetime | None = None) -> None:
    """Saves a finished day. INSERT IGNORE, so a second run or worker changes nothing."""
    rows = _day_rows(db, day, now or _now_ist())
    if rows:
        db.execute(mysql_insert(models.WorkDayStaff).values(rows).prefix_with("IGNORE"))
    db.commit()


def backfill(db: Session) -> int:
    """Once, on first run: what the activity log still holds becomes work_items.
    The log has no record ids and can't merge repeats, so these rows are marked."""
    done = db.get(models.AppSetting, BACKFILL_DONE_KEY)
    if done:
        return 0
    first_live = (db.query(func.min(models.WorkItem.created_at))
                  .filter(models.WorkItem.source_event_id.is_(None)).scalar())
    q = db.query(models.ActivityEvent).filter(
        models.ActivityEvent.route.in_(list(_ROUTE_TEMPLATES)),
        models.ActivityEvent.kind.in_(("save", "delete")),
        models.ActivityEvent.status >= 200, models.ActivityEvent.status < 300,
    )
    if first_live:
        q = q.filter(models.ActivityEvent.created_at < first_live)
    rows = []
    for e in q.yield_per(1000):
        key = _ROUTE_TEMPLATES[e.route]
        if not key.startswith(f"{e.method} "):
            continue
        work = WORK[key]
        rows.append({
            "day": _ist(e.created_at).date(), "created_at": e.created_at, "user_key": e.user_key,
            "user_name": e.user_name, "role": e.role, "work": work.label, "work_group": work.group,
            "route": key[:200], "record": None, "source_event_id": e.id,
        })
    for i in range(0, len(rows), 1000):
        db.execute(mysql_insert(models.WorkItem).values(rows[i:i + 1000]).prefix_with("IGNORE"))
    db.add(models.AppSetting(key=BACKFILL_DONE_KEY, value="1"))
    db.commit()
    return len(rows)


def save_due_days(db: Session, today: date | None = None) -> int:
    """Catches up every finished day that isn't saved yet."""
    today = today or _now_ist().date()
    last = db.query(func.max(models.WorkDayStaff.day)).scalar()
    day = last + timedelta(days=1) if last else db.query(func.min(models.WorkItem.day)).scalar()
    saved = 0
    while day and day < today and saved < MAX_DAYS_PER_RUN:
        save_day(db, day)
        day += timedelta(days=1)
        saved += 1
    return saved


def catch_up(db: Session) -> None:
    """Runs hourly, and before a report so it never waits for that. A failure
    here must not stop the report: unsaved days are worked out live instead."""
    try:
        backfill(db)
        save_due_days(db)
    except Exception:
        db.rollback()
        log.exception("saving the work report failed; will retry later")


# ---------------------------------------------------------------------------
# The report
# ---------------------------------------------------------------------------

def _person(day: date, base: dict, items: list, is_today: bool, now: datetime) -> dict:
    kept = merge_repeats(items)
    counts = Counter(i.work for i in kept)
    start, end = _clock(base["check_in"]), _clock(base["check_out"])
    open_shift = bool(start and not end and is_today)
    if open_shift:
        end = now.replace(tzinfo=None, year=start.year, month=start.month, day=start.day)
    marked = int((end - start).total_seconds() // 60) if start and end and end > start else None
    times = [_ist(i.created_at).replace(year=1900, month=1, day=1) for i in kept]
    person = {
        "key": base["user_key"], "name": base["user_name"], "role": base["role"] or "Unknown", "status": base["status"],
        "shift_in": base["check_in"], "shift_out": base["check_out"], "marked_minutes": marked,
        "active_minutes": (base["active_seconds"] or 0) // 60, "work_count": len(kept),
        "work_done": [{"work": w, "count": c} for w, c in counts.most_common()],
        "details": [{"time": _time(_ist(i.created_at)), "work": i.work, "group": i.work_group, "record": i.record} for i in kept],
        "gaps": quiet_gaps(times, start, end),
    }
    person["longest_gap_minutes"] = max((g["minutes"] for g in person["gaps"]), default=0)
    person["summary"] = summary_text(person)
    return person


def build(db: Session, day: date) -> dict | None:
    """The report for a day, or None when nothing at all was recorded."""
    now = _now_ist()
    is_today = day == now.date()
    saved = [] if is_today else [
        {c: getattr(r, c) for c in ("user_key", "user_name", "role", "status", "check_in", "check_out", "active_seconds")}
        for r in db.query(models.WorkDayStaff).filter(models.WorkDayStaff.day == day)
    ]
    base = saved or _day_rows(db, day, now)
    by_key = {b["user_key"]: b for b in base}
    # "admin" is a login with no staff record behind it, so it isn't an employee.
    items = [i for i in db.query(models.WorkItem).filter(models.WorkItem.day == day) if i.user_key != "admin"]
    for i in items:  # someone who has since left, or wasn't on the staff list that day
        by_key.setdefault(i.user_key, {"user_key": i.user_key, "user_name": i.user_name, "role": i.role, "status": "Not Marked",
                                       "check_in": None, "check_out": None, "active_seconds": 0})
    if not items and all(b["status"] == "Not Marked" for b in by_key.values()):
        return None
    rank = {r: i for i, r in enumerate(ROLE_ORDER)}
    people = [_person(day, b, [i for i in items if i.user_key == k], is_today, now) for k, b in by_key.items()]
    people.sort(key=lambda p: (rank.get(p["role"], len(rank)), p["name"].lower()))
    return {"day": day.isoformat(), "live": is_today, "saved": bool(saved),
            "limited": any(i.source_event_id for i in items), "staff": people}


HEAD_FILL = PatternFill("solid", fgColor="1B2B5E")
HEAD_FONT = Font(bold=True, color="FFFFFF")


def _block(ws, row: int, title: str, headers: list[str], rows: list[list]) -> int:
    ws.cell(row, 1, title).font = Font(bold=True, size=12, color="1B2B5E")
    row += 1
    for c, h in enumerate(headers, 1):
        cell = ws.cell(row, c, h)
        cell.fill, cell.font = HEAD_FILL, HEAD_FONT
    for values in rows:
        row += 1
        for c, v in enumerate(values, 1):
            ws.cell(row, c, v)
    return row + 2


def _headline(p: dict) -> list:
    return [p["status"], f"{p['shift_in'] or '—'} to {p['shift_out'] or '—'}",
            _duration(p["marked_minutes"]) if p["marked_minutes"] is not None else "—", _duration(p["active_minutes"]),
            p["work_count"], _duration(p["longest_gap_minutes"]) if p["gaps"] else "—"]


def excel_response(report: dict, only: str | None = None) -> StreamingResponse:
    """Everyone on a first sheet to compare, then one sheet per employee."""
    people = [p for p in report["staff"] if not only or p["key"] == only]
    wb = Workbook()
    ws = wb.active
    ws.title = "Summary"
    day = date.fromisoformat(report["day"]).strftime("%d-%m-%Y")
    ws.cell(1, 1, f"Staff Work Report: {day}").font = Font(bold=True, size=14, color="1B2B5E")
    headers = ["Role", "Employee", "Status", "Shift", "Hours marked", "Actually active", "Work done", "Longest quiet gap"]
    _block(ws, 3, "Everyone", headers, [[p["role"], p["name"], *_headline(p)] for p in people])
    for col, width in zip("ABCDEFGH", (26, 24, 12, 24, 14, 16, 11, 18)):
        ws.column_dimensions[col].width = width

    used = {"summary"}
    for p in people:
        base = "".join(ch for ch in p["name"] if ch not in ':\\/?*[]')[:28] or "Employee"
        title, n = base, 2
        while title.lower() in used:
            title, n = f"{base} {n}", n + 1
        used.add(title.lower())
        ws = wb.create_sheet(title)
        ws.cell(1, 1, f"{p['name']} ({p['role']})").font = Font(bold=True, size=14, color="1B2B5E")
        ws.cell(2, 1, p["summary"]).alignment = Alignment(wrap_text=True, vertical="top")
        ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=6)
        ws.row_dimensions[2].height = 62
        row = _block(ws, 4, "Overview", ["Status", "Shift", "Hours marked", "Actually active", "Work done", "Longest quiet gap"], [_headline(p)])
        row = _block(ws, row, "Work done", ["Type of work", "Count"], [[w["work"], w["count"]] for w in p["work_done"]])
        row = _block(ws, row, "Work details", ["Time", "Work done", "Record"], [[d["time"], d["work"], d["record"] or "—"] for d in p["details"]])
        _block(ws, row, "Quiet gaps", ["From", "To", "Gap"], [[g["from"], g["to"], _duration(g["minutes"])] for g in p["gaps"]])
        for col, width in zip("ABCDEF", (16, 34, 22, 16, 11, 18)):
            ws.column_dimensions[col].width = width

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(
        buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="Staff_Work_Report_{report["day"]}.xlsx"'},
    )


# ---------------------------------------------------------------------------
# A date range: each day's report, added up per employee
# ---------------------------------------------------------------------------

MAX_RANGE_DAYS = 31


def _range_summary(p: dict, total_days: int) -> str:
    name, count = p["name"], p["work_count"]
    top = p["work_done"][0] if p["work_done"] else None
    text = f"{name} was present {p['days_present']} of {total_days} day{'' if total_days == 1 else 's'}"
    if p["marked_minutes"]:
        pct = round(p["active_minutes"] / p["marked_minutes"] * 100)
        text += f", marked {_duration(p['marked_minutes'])} and was active in the software for {_duration(p['active_minutes'])} ({pct}%)"
    elif p["active_minutes"]:
        text += f" and was active in the software for {_duration(p['active_minutes'])}"
    text += "."
    text += (f" They completed {count} work item{'' if count == 1 else 's'}, mostly {top['work'].lower()} ({top['count']})."
             if top else " No work was recorded.")
    if p["gaps"]:
        g, n = max(p["gaps"], key=lambda x: x["minutes"]), len(p["gaps"])
        when = date.fromisoformat(g["date"]).strftime("%A, %d-%m")
        text += (f" There {'was 1 quiet gap' if n == 1 else f'were {n} quiet gaps'} of 1 hour or more;"
                 f" the longest was {_duration(g['minutes'])} on {when}.")
    return text


def build_range(db: Session, start: date, end: date) -> dict | None:
    """Each day's report (the same as the single-day one), added up per employee."""
    total_days = (end - start).days + 1
    people: dict[str, dict] = {}
    limited = False
    for i in range(total_days):
        day = start + timedelta(days=i)
        report = build(db, day)
        if not report:
            continue
        limited = limited or report["limited"]
        for p in report["staff"]:
            agg = people.setdefault(p["key"], {
                "key": p["key"], "name": p["name"], "role": p["role"], "shift_in": None, "shift_out": None,
                "marked_minutes": 0, "active_minutes": 0, "work_count": 0, "days_present": 0,
                "work_done": Counter(), "details": [], "gaps": [], "days": [],
            })
            agg["name"], agg["role"] = p["name"], p["role"]   # as on the latest day
            agg["marked_minutes"] += p["marked_minutes"] or 0
            agg["active_minutes"] += p["active_minutes"]
            agg["work_count"] += p["work_count"]
            agg["days_present"] += p["status"] == "Present"
            agg["work_done"].update({w["work"]: w["count"] for w in p["work_done"]})
            agg["details"] += [{**d, "date": day.isoformat()} for d in p["details"]]
            agg["gaps"] += [{**g, "date": day.isoformat()} for g in p["gaps"]]
            agg["days"].append({"date": day.isoformat(), "status": p["status"], "shift_in": p["shift_in"], "shift_out": p["shift_out"],
                                "marked_minutes": p["marked_minutes"], "active_minutes": p["active_minutes"],
                                "work_count": p["work_count"], "longest_gap_minutes": p["longest_gap_minutes"]})
    if not people:
        return None
    rank = {r: i for i, r in enumerate(ROLE_ORDER)}
    staff = []
    for p in people.values():
        p["work_done"] = [{"work": w, "count": c} for w, c in p["work_done"].most_common()]
        p["longest_gap_minutes"] = max((g["minutes"] for g in p["gaps"]), default=0)
        p["status"] = f"Present {p['days_present']} of {total_days} days"
        p["summary"] = _range_summary(p, total_days)
        staff.append(p)
    staff.sort(key=lambda p: (rank.get(p["role"], len(rank)), p["name"].lower()))
    return {"day": start.isoformat(), "range": {"from": start.isoformat(), "to": end.isoformat(), "days": total_days},
            "live": end >= _now_ist().date(), "saved": False, "limited": limited, "staff": staff}


def _sheet_title(name: str, used: set) -> str:
    base = "".join(ch for ch in name if ch not in ':\\/?*[]')[:28] or "Employee"
    title, n = base, 2
    while title.lower() in used:
        title, n = f"{base} {n}", n + 1
    used.add(title.lower())
    return title


def excel_range_response(report: dict, only: str | None = None) -> StreamingResponse:
    """Everyone's period totals first, then one sheet per employee with a day-by-day table."""
    people = [p for p in report["staff"] if not only or p["key"] == only]
    rng = report["range"]
    fmt = lambda iso, f="%d-%m-%Y": date.fromisoformat(iso).strftime(f)
    period = f"{fmt(rng['from'])} to {fmt(rng['to'])}"
    wb = Workbook()
    ws = wb.active
    ws.title = "Summary"
    ws.cell(1, 1, f"Staff Work Report: {period}").font = Font(bold=True, size=14, color="1B2B5E")
    _block(ws, 3, "Everyone", ["Role", "Employee", "Days present", "Hours marked", "Actually active", "Work done", "Work per day", "Longest quiet gap"],
           [[p["role"], p["name"], p["days_present"], _duration(p["marked_minutes"]), _duration(p["active_minutes"]), p["work_count"],
             round(p["work_count"] / rng["days"], 1), _duration(p["longest_gap_minutes"]) if p["gaps"] else "—"] for p in people])
    for col, width in zip("ABCDEFGH", (26, 24, 13, 14, 16, 11, 13, 18)):
        ws.column_dimensions[col].width = width
    used = {"summary"}
    for p in people:
        ws = wb.create_sheet(_sheet_title(p["name"], used))
        ws.cell(1, 1, f"{p['name']} ({p['role']}) · {period}").font = Font(bold=True, size=14, color="1B2B5E")
        ws.cell(2, 1, p["summary"]).alignment = Alignment(wrap_text=True, vertical="top")
        ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=7)
        ws.row_dimensions[2].height = 75
        row = _block(ws, 4, "Day by day", ["Date", "Status", "Shift", "Hours marked", "Actually active", "Work done", "Longest quiet gap"],
                     [[fmt(x["date"], "%a %d-%m"), x["status"], f"{x['shift_in'] or '—'} to {x['shift_out'] or '—'}",
                       _duration(x["marked_minutes"]) if x["marked_minutes"] is not None else "—", _duration(x["active_minutes"]),
                       x["work_count"], _duration(x["longest_gap_minutes"]) if x["longest_gap_minutes"] else "—"] for x in p["days"]])
        row = _block(ws, row, "Work done", ["Type of work", "Count"], [[w["work"], w["count"]] for w in p["work_done"]])
        row = _block(ws, row, "Work details", ["Date", "Time", "Work done", "Record"],
                     [[fmt(x["date"], "%a %d-%m"), x["time"], x["work"], x["record"] or "—"] for x in p["details"]])
        _block(ws, row, "Quiet gaps", ["Date", "From", "To", "Gap"],
               [[fmt(g["date"], "%a %d-%m"), g["from"], g["to"], _duration(g["minutes"])] for g in p["gaps"]])
        for col, width in zip("ABCDEFG", (14, 26, 30, 14, 16, 11, 18)):
            ws.column_dimensions[col].width = width
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(
        buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="Staff_Work_Report_{rng["from"]}_to_{rng["to"]}.xlsx"'},
    )
