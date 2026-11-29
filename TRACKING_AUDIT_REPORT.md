# Edit History, Joshine and Activity Log: audit report (2026-11-29)

I checked every page and every form. I asked three questions:

1. Does **Edit History** record every change people make?
2. Can **Joshine** explain every page and form, and do her words still match the screen?
3. Does the **Activity Log** record every action, with a name people can read?

Nothing is committed.

## How I checked

- **Edit History.** A script read the backend code. It listed all 262 routes that save or delete, and showed which ones write an Edit History row. I then matched these against the 42 Edit History dialogs on the pages.
- **Activity Log.** I read the real database (read only). I counted the save and delete rows that the log could only show as "Saved changes in …".
- **Joshine.** The tour checker confirms every page has a tour and every step points at something on screen. I also looked for big forms with no form tour. Finally, I read the tour text against recent changes.

## 1. Edit History

### What was missing (now fixed)

**Sheet Collection and Reconciliation steps.** These pages show the trip's Edit History, but their own buttons never wrote to it. These steps are now recorded, with who did it:

| Step | Page | Note shown |
|---|---|---|
| Sheet Delivered / Sheet Delivery Undone | Sheet Collection | — |
| Advance Checked | Sheet Collection | "Correct", or "Mismatch — right amount ₹4,000: reason" |
| Sheet Reported Missing | Sheet Collection | — |
| Sheet Received | Reconciliation | — |
| Sheet Rejected | Reconciliation | the reason |
| Sheet Not Received | Reconciliation | — |
| Resubmitted for Verification | Reconciliation | — |
| LR Saved | LR / Consignment form | — |

- These appear in all 7 trip Edit History dialogs: Assign, Completed, Deleted, History, Reconciliation, Sheet Collection and Verification.
- Trip History already showed a short reason line under the step. The other 6 dialogs now show it too. It appears only when there is a reason.
- The Trip Overview Report already got these steps from the work log. It now shows each step once, not twice.

**Staff Attendance.** When an Admin closed or reopened someone else's shift, nothing was recorded. "Shift Closed" and "Shift Resumed" now appear in that page's Edit History. A person closing their own shift is still not logged as an edit, as before.

### Checked and fine

- **Tyre Management:** fits and removals come straight from the fitment records. A swap shows as a removal and a fit.
- **Leave, Edit, Deletion and Payment approvals:** their history comes from the request records themselves, so nothing is missed.
- **Security settings and logins:** these go to the security audit log, which the Security page shows.
- **Odometer corrections:** these have their own log.
- **Chat, notes, notices, to-dos, meetings and notifications:** these are personal, so they have no Edit History. The Activity Log covers them, below.

### Gaps I did not change (for you to decide)

1. **Most Edit Histories say who did what and when, but not what changed.**
   - Only Trips, Customers and Our Facilities keep the old and new values.
   - The others (trucks, drivers, staff, fuel, maintenance, EMI and so on, about 26) only say, for example, "Truck Edited".
   - Adding old → new values means a new column for each of those histories, plus a line in each dialog. That changes about 26 dialogs, so I left it for you to decide.
2. **A permanent delete also wipes that record's Edit History.** This applies to trucks, drivers, staff, vendors, tyres and trips. (Customers keep theirs.) The Activity Log now names the delete, for example "Truck permanently deleted", so there is still a trace.
3. **Pages with no Edit History:**
   - Customer Detention (party halt paid / undo)
   - Recurring Payments (on the Finance dashboard)
   - Base Tyre Cost (saved together with the tyre quantities, which are logged)
   - Vendor Categories
   - Celebrations settings

   All of these are now named in the Activity Log.

## 2. Joshine

- **Every page has a tour:** 79 page tours.
- **Every page with Edit History** has a tour step for that button.
- **Out-of-date text fixed (2 places):**
  - Sheet Collection's "Pending" card now says the sheet "isn't delivered yet and isn't entered in Reconciliation either". This matches the Yard Supervisor fix.
  - The dashboard's "Sheets to collect" step now says the same.
- **Forms with no tour.** Two real data-entry forms had none. Both now have one:
  - **Manage Tyres:** the diagram, Bulk Removal, Tyre Rotation, Remove Tyre, Attach a New Tyre, and where the steps are recorded.
  - **Move to Inventory** (Retread Queue): who retreaded it, cost, expected range, proof.
- **Smaller forms still without a tour:** Schedule a meeting, Owner View password, the driver's vehicle and advance prompts, and the tyre range settings dialog. Each has only one to three fields, so I left them.
- **Form tours:** 24 → 26. The tour checker passes.

## 3. Activity Log

- **Before:** on the real data, 1,646 of 2,251 save and delete rows had no name. They showed only as "Saved changes in Notifications", "Saved changes in Drivers" and so on. Every save that isn't Staff Work Report work had no name. That included "Driver added", "Truck added", "Staff edited", every delete and restore, uploads, settings and notifications.
- **Now:** all 177 of those routes have a plain name. On the real data, 2,250 of 2,251 rows are named. The last one is from a route that no longer exists.
- Uploads such as "/files/staff/12/aadhar" and document renewals were logged with their text kept in the address, so they never matched a name. They now match: "Document uploaded", "Document renewal undone".
- A new test fails if someone adds a save route without a name.
- Page names: every sidebar page has a screen name. The 4 pages not in the sidebar are Login, My Profile, and two pages that only forward you elsewhere, so nothing was missing.

## Performance

- **New Edit History rows:** each is one small insert, in the same save as the change. It happens only when someone presses that button. No polling, no extra reads.
- **Activity Log names:** looked up once per route and then remembered (cached). The Activity Log page does no extra work.
- **Screen:** the reason line only renders when there is a reason. No layout or loading changes.

## Files changed

**Backend**
- `routers/trips.py` (new `_log_sheet_event`, used by 9 steps)
- `routers/attendance.py`
- `models.py`
- `schemas.py`
- `main.py` (two enum migrations)
- `trip_overview.py`
- `work_report.py` (`NOT_WORK_NAMES`, names by pattern, cached)
- New test: `tests/test_edit_history_steps.py`

**Frontend**
- The 7 trip pages and `attendance/staff/page.tsx`
- `lib/api.ts`
- `lib/page-tours.ts`
- `lib/form-tours.ts`
- `ManageTyresDialog.tsx`
- `maintenance/retread-queue/page.tsx`

## Checks

- **Backend:** the new tests pass (6), the related tests pass (102), and the full suite passes: **4,425 passed** (6 min 9 s).
- **Database:** both enum changes ran on the copy database `canaan_scripttest`.
- **Frontend:**
  - `tsc` is clean;
  - `eslint` is clean on the changed files;
  - the tour check passes (79 page tours, 26 form tours);
  - the field check passes.
