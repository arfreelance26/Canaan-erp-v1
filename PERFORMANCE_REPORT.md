# Performance pass — 2026-11-29

**Goal:** the app felt slow, laggy and jittery. Find the causes, fix them, and keep every page looking and refreshing the way it was designed.

**Rules followed**
- No layout or design changes.
- No change to how or when pages load. Loading screens, spinners and skeletons are untouched. Pages still update live when data changes.
- The only things changed are how much work the app does when **nothing** changed, and two animations that made pages feel slow (listed in section 3).

**Not measured in a running browser.** The servers were not started. Every number below was measured directly: in-process against the copy database (`canaan_scripttest`), or with small scripts and tests. Please check how it feels on your machine. Section 6 lists what to look at.

---

## 1. What was actually causing the lag (in order of impact)

| # | Cause | What it did | Fix |
|---|---|---|---|
| 1 | **Activity pings were broadcast to everyone.** Every open tab sends page views and clicks to the server every 10 s (and worked time every 5 min). The server announced each one to every browser as "data changed". | With 10 people online, every open page in the company re-loaded its data and re-drew itself about **once a second**, all day. This was the main jitter. | The server no longer announces these two background pings. The browser also ignores them, in case an old server is still running. Nothing on screen shows them live: the Activity Log has its own event. |
| 2 | **The trip list is 2.6 MB and was sent uncompressed.** | Each refresh of a trip page downloaded 2.6 MB: 1 to 3 s on an office or mobile link. | The API now gzips its replies: **2.6 MB → 125 KB** (5%), about 17 ms of server CPU. Fuel logs 448 → 59 KB, tyres 468 → 17 KB. |
| 3 | **The browser cache overflowed browser storage on every refresh.** The cache keeps lists in browser storage (`localStorage`, about 5 MB per site). `/trips` (2.6 MB) plus Sheet Collection's copy (2.6 MB) is more than that, because the browser stores text at 2 bytes per character. | Every refresh: (a) the whole list was turned into text **twice** to compare it, (b) a ~5 MB write was attempted and failed, (c) the clean-up then **read and parsed every stored entry**, then retried. All of it blocked the screen. | (a) Compare the server's own text instead (near free). (b) Skip the write when nothing changed. (c) Do writes in idle time, between frames. (d) Clean-up reads only each entry's timestamp. (e) A write that can't fit isn't retried until the data changes. |
| 4 | **"Same data" still re-drew the page.** Each refresh turned the server reply into brand-new objects, even when nothing had changed. | React re-drew every table, chart and card on every refresh, and charts replayed their animation. | When the data is unchanged, the cache hands back the same objects, so React skips the redraw. See "the one-minute rule" in section 2. |
| 5 | **Background tabs kept working.** Timers in the top bar, sidebar, bell and celebrations kept fetching while you were on another tab. | Wasted network and CPU, and a burst of catch-up work when you came back. | A hidden tab rests. The moment you come back, it refreshes once if anything came due. |
| 6 | **Page-open animation blurred the whole page.** On every page change, the shell faded the page in with a 2 px blur. | Blurring the whole page re-paints all of it on every frame. It was the single biggest cost of opening a page. | The fade and small rise are kept. The blur is now used only on small marked pieces. |
| 7 | **The section-by-section entry animation was slow.** Each section took 0.6 s, starting 100 ms apart, so the 10th section finished at **1.55 s**. | Every page *felt* slow to open, even when its data was ready. | Same motion and same bounce, now 0.4 s and 40 ms apart. Everything has settled by **0.8 s**. |
| 8 | **Dialogs opened with a blur too.** | Big forms like the trip sheet stuttered as they opened. | Same fade and zoom, same 300 ms, without the blur. |

---

## 2. Shared code (helps every page)

### `frontend/src/hooks/useAutoRefresh.ts` (used by 50 pages)
- Ignores "data changed" events for background pings (activity, usage).
- **While the live connection is open,** the safety-net poll runs once a minute. Before, every few seconds. Every save in the app already arrives instantly as a live event.
- **When the live connection is down** (e.g. hosting without WebSockets): unchanged. It polls at each page's own interval, as before.
- Hidden tab: no refreshing. The moment the tab is shown again, it refreshes once if anything came due.

The "don't refresh while typing" rule is kept exactly as it was.

### `frontend/src/lib/api-cache.ts` and `frontend/src/lib/api.ts`
- `cacheStore()`: compares a refresh with the cached copy using the server's own response text. If unchanged, it returns the **same object** as before, and skips the storage write unless it has been 5 minutes.
- **The one-minute rule (`STABLE_MS`).** Unchanged data keeps the same object for at most 60 s, then a fresh copy once. Labels worked out from the clock ("Overdue", "Expiring soon", "today / yesterday", "2 days ago") still update within a minute, as they did when every refresh rebuilt everything. Without this, they could have gone stale, e.g. across midnight.
- `mapList()` and `convert()`: the 60 converters (`toTrip`, `toTruck`, …) are remembered for each response. The same reply gives back the same converted list, so 1,688 trips aren't rebuilt for nothing. I checked all 60 converters: none reads the clock or any changing state.
- Storage writes:
  - happen in idle time, and are merged if several come close together;
  - are still made when the tab hides or closes;
  - a pending write is dropped if its data was invalidated in the meantime;
  - a write too big to fit isn't retried, and doesn't empty the rest of the cache again, until its data changes.
- The clean-up reads each stored entry's time from the end of its text instead of parsing megabytes.
- `rawReq()` reads the reply as text, then parses it (same result as before), so the cache can compare and store that text directly.
- Tested in isolation:
  - same object when unchanged;
  - storage text identical to before;
  - invalidation drops pending writes;
  - oversized writes are not retried;
  - the one-minute window.

### `frontend/src/context/WebSocketContext.tsx`
- `subscribe` and `isConnected` are now stable. Before, they were new on every render, so every page's live subscriptions were torn down and re-made, and every consumer re-rendered.

### `frontend/src/context/NotificationContext.tsx` (the bell, dashboards)
- Ignores the background-ping events. Before, every activity ping reloaded all notifications.
- An unchanged reload keeps the same alert lists, and the shared value is memoised. Before, every 10 s poll re-rendered everything that reads notifications.
- Its 10 s poll rests while the tab is hidden.

### `frontend/src/context/BirthdayContext.tsx`, `SeasonContext.tsx`, `FoundingContext.tsx`
- An unchanged reload keeps the same data, and each shared value is memoised. Before, every window focus re-rendered all their readers.
- Their 30-minute timers rest while the tab is hidden.

### New helpers
- `frontend/src/lib/visible-interval.ts`
  - `setVisibleInterval`: a `setInterval` that rests while the tab is hidden and runs once on return.
  - `whenIdle`: runs a DOM check after the frame is drawn.
- `frontend/src/lib/same.ts`
  - `sameOr`: keep the old value if the new one is identical (for up to a minute).
  - `sameList`: keep the old list if it holds the very same items.
  - `BACKGROUND_RESOURCES`: activity and usage.

---

## 3. Animations

| File | Before | After | Why |
|---|---|---|---|
| `frontend/src/styles/legacy.css` (`animate-stagger`, 77 pages) | 0.6 s per section, 50/150/…/950 ms delays (last done at 1.55 s) | 0.4 s, 40/80/…/400 ms (last done at 0.8 s). Same motion, same bounce. | Pages felt slow to open |
| `frontend/src/lib/motion/index.ts` (`useEnter`, every page change) | fade + rise + **2 px blur of the whole page** | fade + rise. The blur is kept only on small `[data-enter]` pieces. | Blurring the whole page every frame was the biggest cost of opening a page |
| `frontend/src/styles/motion.css` (`animate-modal-in`, every dialog) | fade + scale + 4 px blur, 300 ms | fade + scale, 300 ms | Big forms stuttered while opening |

Not changed: dropdowns and pop-overs (150 ms, small), Joshine's own animations, the celebration decorations (24 snowflakes on one canvas, already paused when the tab is hidden), the progress bars, and hover effects. All of them are light.

---

## 4. Page by page

### Layout (on every page)

| File | Change |
|---|---|
| `components/layout/Topbar.tsx` | Its 7 polls (edit/deletion requests every 5 s, maintenance every 20–60 s, …) rest while the tab is hidden. An unchanged reply keeps the same list, so no top-bar re-render. Wrapped in `memo`: hovering or collapsing the sidebar no longer re-renders the 1,900-line top bar. |
| `components/layout/AppShell.tsx` | Gives the top bar a stable menu callback, so `memo` holds. |
| `components/layout/Sidebar.tsx` | Chat-unread and payment-request polls (20 s) rest while the tab is hidden. |
| `components/layout/AlertsButton.tsx` | The presence-dot poll rests while the tab is hidden. |
| `components/joshine/JoshinePet.tsx` | The "is a form open?" check (every 600 ms) runs in idle time and rests while the tab is hidden. It reads layout (`offsetParent`), which in the middle of an animation forces the browser to re-layout. |
| `components/joshine/JoshineFace.tsx` | Her eyes used to measure her position on **every** mouse event (100+ a second on many mice). Now once per frame, with the same eye movement. |
| `hooks/useAttendanceGate.ts` | The 10 s attendance check rests while the tab is hidden. |

### Pages

| Page | Change |
|---|---|
| Dashboard (all roles), Our Fleet, Drivers, Staff, Customers, Vendors, Trip History, Assign, Current, Completed, Available, Flagged, Deleted, Pending Audit, Audit Verified, Sheet Collection, Verification, Reconciliation, Truck Maintenance, Fuel, Tyres, EMI, Compensation, Attendance, Leave, Approvals, Compliance, Vehicle/Driver Record, Reports… (every page using the shared API) | No page code changed. Covered by section 2: unchanged refreshes no longer re-draw, the trip list is compressed, storage no longer blocks, and there's no once-a-second refresh storm. |
| Profitability (`insights/pl-summary`) | An unchanged reload keeps the same figures, so its tables don't re-sort and re-draw. The spinner on reload is unchanged. |
| Journey Profitability | The same. |
| Running Cost Calculator | (1) Its 13 lookup tables keep the same object when a reload brings the same figures. Before, every reload re-rendered all ~50 truck cards. (2) Truck cards are memoised: **typing in one card no longer re-renders every card** in the list view. The cards' callbacks only use refs, the truck and the mode, so skipping a render is safe. |
| Trip Profitability Calculator | Truck cards are memoised. Typing in the truck search no longer re-renders every card. Trip-detail fields still update all cards, as they must. |
| Canaan Chat | While the live connection is open, the safety-net poll runs every 10 s instead of every 2 s. New, edited and deleted messages already arrive live. With no connection it's still every 2 s. |
| Security | Its 30 s refresh rests while the tab is hidden. |
| Activity Log | Its 30 s fallback refresh rests while the tab is hidden. |
| Fuel History | Its 60 s refresh rests while the tab is hidden. |
| Customer Detention, Truck Maintenance (scheduled / sent back), Staff (freeze events) | These lists come from live (uncached) calls. An unchanged reply now keeps the same list. |
| Dashboard: Current Trips card | An unchanged refresh keeps the same list. |
| Segmented control (`components/base/segmented-control`) | No re-render when the selection marker hasn't moved. |

### Deliberately left as they were
- **Verification, Reconciliation and Sheet Collection** still get a new list on each refresh.
  - Verification and Reconciliation rely on that to re-fetch the visible page's closures and sheets, so another user's edit shows up.
  - Sheet Collection recalculates "Overdue" (sheet received over a day ago) from the clock at that moment.
  - Keeping the old list would have changed that behaviour, so I didn't.
- Every loading screen, spinner, skeleton, refresh interval and live event.

### Forms checked
Trip form, trip sheet, maintenance record, tyres, invoices, verify trip, booking sheet, salary, truck, routes, drivers, staff, and the rest.
- None draws anything while closed, and their data loads wait until they open.
- Per-keystroke work in the big forms is small lookups.
- The only form-level change is the dialog-open animation (section 3).

---

## 5. Backend

### `backend/main.py`
- `_REALTIME_EXEMPT_PREFIXES` gains `/activity` and `/usage`. Background pings are no longer broadcast as "data changed". Real saves still are.
- New `_CompressJson` middleware:
  - gzip (level 5, replies of 2 KB or more), only when the browser accepts it (they all do);
  - **stored files (`/files`) and the live socket (`/ws`) are left alone;**
  - added **after every other middleware**, so it is the outermost layer. The full test run caught that the work report, which reads each save's reply to name the record, was being handed the compressed bytes. Moving compression to the outside fixed it, and that test passes again.

### `backend/tests/test_perf_middleware.py` (new, 4 tests)
- JSON replies are gzipped, and still read as JSON.
- A client that doesn't accept gzip gets plain replies.
- Stored files aren't gzipped.
- Activity and usage pings aren't broadcast, while a real save still is.

### Checked and left
`/trips` takes about 0.35 s on the server for 1,688 trips. It uses 24 queries, so there's no query-per-row problem. That's ordinary database and serialisation work, and compression now hides most of its cost on the network.

---

## 6. Checks run

**Frontend**
- `tsc`: clean.
- `eslint` on all 33 changed or new files: clean.
- `check:tours`: 79 page tours, 24 form tours, 168 tags.
- `check:fields`: 432 fields.

**Cache logic** (isolated test script): every case passes.

**Backend**
- The new tests and the activity tests pass: 20 tests.
- Full suite: **4,419 passed**, after the middleware-order fix.

### Please try on your machine (after deploying)
1. **Restart the backend.** The compression and the no-broadcast change are server-side.
2. Open the Dashboard and Trip History with a few people online. The once-a-second flicker and stutter should be gone.
3. Save something on another computer. It should still appear right away. Live updates are unchanged.
4. Open a few pages. They settle by 0.8 s instead of 1.55 s, with no blur stutter. Open a big form (trip sheet). It opens smoothly.
5. Running Cost Calculator, list view: typing in a truck card should be smooth.
6. Leave a tab in the background, then come back. It refreshes once, straight away.

### If something feels off
Each change is separate and listed above. The two animation timings are a one-line change each in `legacy.css` and `motion/index.ts`, if you prefer the old feel.

---

## 7. Not done (ideas for later)
- **Two live connections per tab.** `WebSocketContext` and `lib/realtime.ts` each open one. They could share one. It's harmless but redundant.
- **A lighter trip list.** Pages that only need counts or a few fields still download every trip. A slimmer endpoint per page would cut the server's 0.35 s too.
- **Sheet Collection's copy of the trip list.** It's a second 2.6 MB entry that doesn't fit in browser storage. It still works from memory, as before.

---

## 8. Follow-up: about 5 s to open a page from the sidebar (dev only, first visit)

**Where it happens:** on the laptop with `npm run dev`, the first time each page is opened. A second visit is instant.

**Why:** `next dev` (Turbopack) compiles a page the first time it is asked for. The old page stays on screen until that is done.
- The live site doesn't have this. It is a static export, with every page built ahead of time, and the sidebar links are pre-loaded in the background.
- What each page has to compile, beyond the shared app shell, was measured with an import-tree script:
  - mostly 50–150 KB of source, and 410 KB at most (the dashboard, with charts);
  - the heavy libraries (PDF, Excel, maps, tours) already load only when used.
- So the time is the dev server's fixed per-page cost on Windows, not this app's size.

**Fix (dev only):**
- `frontend/src/lib/dev-warmup.ts` (new). After the app opens, it asks the dev server for each sidebar page for your role, and the scripts and styles that page uses:
  - one page at a time, in idle moments, starting 2.5 s after load;
  - Turbopack compiles them in the background, so the first click opens at once;
  - each page is done once per browser tab; Turbopack's own cache keeps the result across restarts.
  - Nothing is drawn and nothing on the page runs: the HTML is only read for its script and style links.
- `frontend/src/components/layout/Sidebar.tsx` starts it, with the same page list the sidebar shows.
- Production: the whole thing is behind `process.env.NODE_ENV === "development"`. A production build removes it, so the live site is unchanged.
- Checked: tsc, eslint, and a node test with a fake dev server:
  - each page once;
  - skips the open page;
  - shared scripts fetched once;
  - stops on unmount;
  - does nothing in production.

**Note:** a click on a page that is still compiling still waits for it, but less, because it's already partway done. After about a minute every sidebar page is ready.

**Optional, on your machine (not code):**
- Add the project folder to Windows Defender's exclusions. The Next.js docs recommend this on Windows: real-time scanning of `.next` and `node_modules` slows every compile.
- Keep the project outside OneDrive. Sync touches the 1.5 GB `.next/dev` cache whenever it changes.

---

# Round 2 — 2026-11-29

Same rules: no UI change, no change to how or when pages load or refresh. Every polling interval is kept exactly as it was.

Round 1 fixed what happens around the pages: the refresh storm, the cache, compression and the heavy animations. This round went after what was left. Each step was **measured first**, and only things that showed up were changed.

## 1. Measured and found fine (left alone, with the numbers)

| Checked | Result |
|---|---|
| Closed forms re-drawn by their page (TripFormDialog, 3,436 lines, with 1,700 trips / 272 customers / 85 drivers passed in) | 0.12 ms per page re-draw. Not a cost, so the forms stay untouched. |
| Typing inside an open TripFormDialog (the biggest form) | 2.4 ms per keystroke, well inside the 16 ms of a 60 fps frame |
| Lists drawn without paging | None big: tables page at 10, Chat loads 50 at a time, Notifications lists only pending items |
| Endless animations | `spin` and `pulse` are GPU-only. The few that repaint are small text shines on celebration days only. |
| Frosted-glass blur, `will-change` | One 24 px strip; layers only on short animations |
| Topbar universal search | Each record's search text is prepared once; under 1 ms per letter |
| Timers firing ≤ 1 s | Only update refs, never re-draw anything |
| Every endpoint an open tab polls (19 measured) | 7–21 ms each on the server, except the two fixed below |

## 2. Server changes

### `backend/routers/trips.py`: the trip list (`GET /trips`), about 30% faster, identical output
- **Before:**
  - it loaded every trip's whole booking-sheet closure and trip-sheet records (wide tables), just to read "has one", the sheet date and the hire amount;
  - it ran one extra query for every Return Trip.
- **Now:**
  - the trips, plus three narrow queries for those values;
  - one query for all Return Trip parents.
- `_enrich` takes these as optional arguments. Every single-trip caller works exactly as before.
- Measured on the copy database:
  - full list 306 → 215 ms;
  - Sheet Collection's list 315 → 223 ms;
  - small filtered lists unchanged (they only fetch their own trips' rows).
- **Checked byte-for-byte:** old and new give the identical JSON for the full list and three filtered lists.

### `backend/main.py`: four trip indexes that never existed
- The startup migrations declared 10 "performance indexes" as `CREATE INDEX IF NOT EXISTS`. MySQL 8 doesn't accept that (it's MariaDB syntax), and each migration step silently skips errors. So none of them was ever created; I confirmed this on the real database.
- The four on `trips` (`status`, `driver_id`, `vehicle_id`, `assigned_date`) now use plain `CREATE INDEX`, the form this file already uses elsewhere. A second run fails with "duplicate key" and is skipped.
- The other six already have an equivalent foreign-key index, so they are left as they were (a duplicate would only slow writes).
- Measured: a truck's trips 9.1 → 4.6 ms, a driver's trips 7.5 → 4.5 ms, active trips 6.9 → 1.7 ms. The gap grows with the number of trips.

### `backend/routers/activity.py`, `backend/models.py`, `backend/main.py`: Admin presence ("last seen")
- The "last seen" query scanned every row of `activity_minutes`: 75,000 rows today, growing with each minute anyone works, kept 180 days. It would have kept getting slower.
- A new index `(user_key, last_at)` answers it with one lookup per person.
- **Exactly the same result**, proven against the old query at 304 cut-off times, including every edge case. (A read late in a minute is stored rounded up to the next minute; the new query accounts for that.)
- 31 → 2.3 ms, and it stays flat as the table grows.
- It's polled every 20 s while the Invite dialog is open.

## 3. Browser changes

| File | Change | Effect |
|---|---|---|
| `lib/api-cache.ts`, `lib/api.ts` | A refresh whose reply text is identical to what's cached reuses the cached data **without parsing it** (`cacheReuse`). The one-minute fresh-copy rule from round 1 is kept, so time-based labels still update. | Saves the 25–40 ms main-thread parse of the unchanged 2.6 MB trip list on every trip-page refresh, about two dropped frames each time. |
| `lib/trip-search.ts` | `tripMatchesSearch` (search on every trip page) looks trucks, drivers and customers up by ID instead of scanning those lists for every trip on every letter. It also keeps each trip's lower-cased text. | 3× faster per keystroke (1.0 → 0.3 ms on this laptop, more on slower PCs). **0 differences** against the old version over 15 queries × 1,700 trips. |
| `app/connect/chat/page.tsx` | The message being typed lives in the chat page, so **every letter re-drew every message bubble** (50 or more). The bubbles are now memoised, and the click handlers are read through a ref. The bubbles now re-draw only when something they show changes. `messagePreview` (pure) moved outside the component. | Typing in Chat no longer re-draws the conversation. The React linter confirms the memo's dependencies are complete. |
| `app/admin/activity-log/page.tsx` | The "Activity by hour" chart (Recharts, the costliest thing on the page) is memoised on its data. Unchanged 30-second refreshes keep the same data (`sameOr`). | Typing in the search box and the "x min ago" clock no longer re-draw the chart. |
| `app/attendance/mark/page.tsx` | The six count-up figures were counted in the page itself, so **the whole 900-line page re-drew on every animation frame** while they counted. Each figure is now a tiny `CountUp` component, starting from the same value as before. | Same count-up; only the numbers re-draw. |
| `components/layout/AlertsButton.tsx` | Presence refresh keeps the same object when nothing changed. | No re-draw on unchanged refreshes |

## 4. Checks

**Backend**
- `/trips`: identical output, old vs new (4 variants).
- Presence: identical at 304 cut-off times.
- 607 related tests pass. Full suite: **4,419 passed** (6 min 36 s).

**Frontend**
- `tsc`: clean.
- `eslint`: clean on all 40 changed files. The only warnings are the existing `<img>` notes.
- `check:tours` and `check:fields` pass.
- Cache test, now including the new reuse path.
- Search comparison: 0 mismatches.

## 5. When you deploy
- **Restart the backend.** On start it creates 5 indexes on the real database (4 on `trips`, 1 on `activity_minutes`). These are additive and take a few seconds. Nothing else in the database changes.
- **Rebuild the frontend** as usual.

---

# Round 3 — 2026-11-29 (after the journeys / P&L work)

Same rules: no UI change, no change to how or when any page loads or refreshes. Every change below was **measured first** and **proven to give the same answers**.

## 1. What was slow (measured on the copy database, every page-opening request timed)

| Request (page) | Before | After |
|---|---|---|
| `/pl-summary/journeys`, whole year (Journey Profitability) | **9.3 s** | **1.7 s** |
| `/pl-summary/journeys`, this month (how the page opens) | 1.06 s | **0.53 s** |
| `/pl-summary/computed`, whole year (Profitability) | 3.5 s | 1.4 s |
| `/pl-summary/computed`, this month (how the page opens) | 0.95 s | **0.41 s** |
| `/pl-summary` (Truck Profitability, reports) | 1.46 s | 0.35 s |
| `/dashboard/trips-overview` (Trip Status card, every dashboard) | 264 ms | **77 ms** |
| `/trips/pnl-summary` (Trip Summary page) | 220 ms | **80 ms** |
| `/trips/customer-profitability` | 790 ms | 495 ms |
| Running Cost endpoints (`cost-per-km`, `cost-parts-*`, `cost-breakdown-all`) | 260–530 ms | 180–245 ms |
| `/daily-summary/live` (Admin morning summary) | 384 ms | 243 ms |

The Excel and PDF downloads of Profitability and Journey Profitability use the same calculation, so they're faster by the same amount.

## 2. The causes and fixes

### A missing database index (`backend/main.py`)
- `trips.return_of_trip_id` is declared indexed in the code, but the column was added later by a migration without the index.
- So every "which Return Trip comes after this trip?" lookup read the whole trips table: 9 ms each, about 580 of them on Journey Profitability.
- Added `CREATE INDEX ix_trips_return_of_trip_id` to the startup migrations. I also checked every index the code declares against the real database, and this was the only one missing.

### One query per trip instead of one for all (N+1)
In the shared Profitability calculation, a year's Journey Profitability made **2,979 queries**. Now it's **183**:
- `journey.py`:
  - `links_known()` reads every Return Trip link once for a read-only pass.
  - `preload_sheets()` loads many trips' sheets in one query, giving exactly what reading `trip.sheet` one by one gave. Each trip has one sheet: the column is unique.
- `journey_pl.py`: uses both, and loads the trips' routes in one query.
- `routers/pl_summary.py`:
  - one query for the sheets of the trips on either side of each between-sheets gap;
  - places are worked out only for gaps that end in the chosen period (only those were ever used). For one month, that was 600+ trip rows and 680 sheets loaded for nothing.
- `daily_summary.py`: the booking closures of trips waiting to be invoiced load in one query instead of ~90.

### The same figures worked out several times (`backend/read_memo.py`, new)
- Profitability's per-km rates asked for each mode's Cost/KM **six times** in one request, re-reading Fuel History, maintenance and documents each time.
- `read_memo.one_pass(db)` remembers the answer of a pure "read" helper for the length of **one calculation only**.
- Outside such a pass, everything runs exactly as before.
- Only functions that never write, and whose answer every caller only reads, are marked. I checked each caller:
  - in `routers/running_cost.py`: the Basic/Advanced Cost/KM, fuel and AdBlue per km, Manual parts, the diesel price, and fitted tyres (the tyre lookup is now its own helper, `_advanced_tyre_per_km`);
  - fuel mileage, AdBlue stats and the maintenance summary (`routers/maintenance.py`);
  - the document costs (`routers/trucks.py`);
  - each truck's normal km (`emi_alloc.py`);
  - each truck's sheet order (`trip_km.py`).
- The Running Cost endpoints, Customer Profitability and the Profitability calculations each run as one pass.

### Reading only what's needed
- `trip_km._ordered_sheets`: selects the 9 columns it uses instead of whole trip and sheet rows. That's 200 → 20 ms per call, and it's called 2–3 times per Profitability request.
- `routers/dashboard.py` (Trip Status card): selects the 7 fields the card shows instead of every trip row in full.
- `routers/trips.py` (Trip Summary page): works out the P&L km of the 10 trips on the page, instead of every trip in the company.

## 3. Proof the answers didn't change
- **Profitability family:** 30 outputs (Profitability, Journey Profitability with and without "only journeys", Truck P&L; 3 periods × 3 modes) were saved before and compared after. They are **byte-for-byte identical**, with the same checksum (`04ec89e6…`) before and after.
- **Running Cost (9 endpoints) and Customer Profitability:** identical with the memo on and off.
- **Trip Summary:** the 10-trip km matches the all-trips km on all 1,982 checks (every page in two orders, plus 40 random pages).
- **Daily summary:** identical apart from its "built at" time.
- **Dashboard Trip Status card:** the same trips with the same dates. Trips **on the same date** used to come in whatever order MySQL picked, and that order changed with the narrower query. It's now a fixed order: date, then the order trips were created. The "Pending Invoice" list was already in that order, so it's unchanged.

## 4. Looked at and left alone (with the numbers)
- **Frontend tables:** every big table already pages at 10 rows (`PagedTbody`, 93 places). There's nothing heavy to draw.
- **Scroll, mouse and wheel handlers:** all passive and limited to one frame. Only 2 `transition-all` and 3 blurs in the whole app.
- **Timers:** all rest while the tab is hidden; the ones that run every few seconds only update small pieces.
- **Date indexes** (driver attendance etc.): an index would save about 1 ms on today's sizes (1.5 → 0.3 ms), which isn't worth slowing every save.
- **Two live connections per tab:** merging them would put live updates at risk for a gain of microseconds. The server allows 500 connections.
- **The full driver attendance history** (727 KB) is only loaded by the Driver Attendance page, as designed. The Dashboard loads just today's.

## 5. Checks
- The related tests passed as changes were made. Profitability, journeys, Approx KM and empty runs: 39 + 16 tests.
- **The full suite is not confirmed for round 3.** A first run ended with "Unknown database 'canaan_pytest'". Only its last lines were kept, which showed the database being missing, not which test failed. A second run reached **99% with no failures**, then the system stopped it because the laptop was low on memory. It needs one more full run.
- No frontend file was changed in this round.

## 6. When you deploy
- **Restart the backend.** On start it creates the one missing index (`trips.return_of_trip_id`), which takes a second.
- No frontend rebuild is needed for round 3.
