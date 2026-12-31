# Scheduling, booking, attendance, kiosk & calendar sync

Owner paths: `src/lib/scheduling/**`, `src/lib/calendar/**`, `src/app/(app)/schedule/**`, `src/app/kiosk/**`,
`scripts/seed/scheduling.ts`, `tests/scheduling*.ts`.

## Domain API (`@/lib/scheduling`)

Every mutation is a plain function `(tx, viewer, input)` and must run inside `db.transaction()`.

| Function | What it does |
|---|---|
| `bookSession` | Locks the session row `FOR UPDATE`; re-checks status, family booking window/cutoff (org settings `bookingWindowDays`, `familyBookingCutoffMinutes`; unset = no limit), duplicate, eligibility, capacity → `booked` or `waitlisted` (positions), entitlement, idempotency key. |
| `cancelBooking` | `mode: auto` (policy by time) / `late` (staff) / `waive` (staff, reason). Settles credits (release / forfeit), records fee penalties as a billing task, then promotes the waitlist in the same transaction. |
| `markAttendance` | `attended` → consume; `no_show` → policy (forfeit / release / release + fee task). Staff corrections between the two keep the ledger consistent. Kiosk may only check in. |
| `promoteWaitlist` | Fills open spots in order; re-checks eligibility and reserves credits; candidates that can't be charged are skipped (stay waitlisted) with an audit event `booking.waitlist_skipped`. Enqueues `notify.waitlist_promoted`. |
| `rescheduleBooking` | Atomic cancel + book (`rescheduled_from_booking_id`); both sessions locked in id order. Policy applies to the cancel unless staff waive. |
| `restoreBookingCredit` | Staff override (schedule.manage, reason) → `restoreCredit`. |
| `generateSeriesSessions` / `seriesOccurrences` | Weekly series → sessions in facility local time (each date converted independently, so 6:00 AM stays 6:00 AM across DST). Idempotent on `(series_id, starts_at)`. |
| `createSession`, `updateSession`, `substituteCoach`, `cancelSession` | One-off sessions; optimistic `version`; substitution keeps `original_coach_user_id`; session cancel releases all credits and enqueues `notify.session_cancelled` (dedupe `notify.session_cancelled:<sessionId>`). |
| `findAvailableSlots`, `bookPrivateSlot` | coach_availability − sessions (with both sides' buffers) − busy_blocks − exclusive-resource sessions. Families may book only offered slots of `public_bookable` services. |
| `checkEligibility`, `resolveEntitlement` | Reusable by other modules (e.g. POS / billing previews). |
| `attendanceHistory` + `AttendanceHistoryPanel` (`@/lib/scheduling/components/attendance-history`) | Per-athlete history, counts, attendance rate, milestones 10/25/50/100/250/500. Enforces `profile.read`. |
| Kiosk ready check (`src/lib/checkins/core.ts`: `issueKioskReadyPass`, `submitKioskReady`) | After a PIN match the kiosk may offer a four-tap ready check for the session just checked in to: single-use 3 minute pass, skippable, returns to the PIN pad after 25 seconds idle, reads nothing back. `kioskPinCheckIn` itself is unchanged. The session page also carries the "Readiness" card and the optional planned intensity (`schedule_sessions.intended_rpe`). See `docs/modules/checkins.md`. |
| `kioskRoster`, `kioskCheckIn` | Today's sessions; athletes as "First L." plus kiosk-flagged alert text only. Both refuse names/booking-id check-in for the kiosk role when the org setting `kioskPinOnly` is on. |
| `editSeriesSessions` (`series-edit.ts`) | Scope `this` / `following` / `all` (upcoming only) for local start time, duration, coach, room, capacity, waitlist size. Locks every target session `FOR UPDATE` in id order, checks the anchor's `version`, bumps `version` on each changed session, queues calendar sync, audits `session.series_edit`, and enqueues `notify.session_changed` (dedupe `notify.session_changed:<id>:<version>`) when time/coach/room changed. `following`/`all` also update the series template. Coach change on `this` = substitution (original kept); on `following`/`all` = reassignment. Exclusion-constraint conflicts roll the whole edit back with the conflicting date named. |
| — capacity rules | Bookings are never dropped. If a new capacity/waitlist size is below what a session already holds, `onCapacityConflict` decides: `refuse` (default — nothing written, conflicts returned per session), `skip_conflicting` (those sessions keep their size), `keep_bookings_over_capacity` (new size applied; everyone stays; new bookings go to the waitlist). Capacity-only edits don't notify families. |
| `cancelSeriesFrom` | Cancels every upcoming session of a series from a local date via `cancelSession` (credits released, one `notify.session_cancelled` each) and ends the series the day before (deactivates it if that is before `starts_on`). Audit `series.cancel_from`. |
| `generateSeriesSessions` | Also idempotent per local date, so an edited session never gets a twin at the template time. |
| `bookBatch`, `nextSeriesSessions` (`batch-booking.ts`) | Family multi-booking: several athletes × one session, and/or one session + the same weekday for the next N weeks (≤ 12; ≤ 24 items). All sessions locked in id order first; items run in start order (limited credits go to the earliest) and each runs `bookSession` in its own savepoint. `all_or_nothing` rolls everything back on any failure (results still list why); `partial` keeps successes. Per-item idempotency key `<batchKey>:<sessionId>:<athleteId>`. Names of athletes the viewer can't see are never echoed. UI: `/schedule/family-book?session=…`. |
| `setCheckInPin`, `kioskPinCheckIn` (`kiosk-pin.ts`) | Optional 4–6 digit PIN per athlete, set/cleared by anyone with `booking.create` on the athlete (staff or a guardian with `can_book`; never the kiosk). Trivial PINs (repeats, straight runs) refused; unique per org. Stored only as HMAC-SHA256(HKDF(`SESSION_SECRET`), `<orgId>:<pin>`) in `athlete_checkin_pins` (see `pin-hash.ts` for why keyed hash, not bcrypt; rotating `SESSION_SECRET` invalidates PINs). Kiosk: 5 wrong PINs within 15 min per kiosk login session (key = session token hash, table `kiosk_pin_attempts`, row-locked) → 5-minute lock + audit `kiosk.pin_lockout`; wrong PINs return instead of throwing so the counter commits. A match checks in that athlete's open sessions today and shows only "First L.", kiosk alerts and session times. UI: PIN pad on `/kiosk`; set on `/schedule/athletes/<id>#checkin-pin`. Demo seed: Eli = `2580` (synthetic). |
| Attendance corrections | `markAttendance` between `attended` and `no_show` re-settles via `resettleBookingCharge` (`@/lib/credits`): the booking's net charge (−Σ ledger `delta_available`) is moved to what the new outcome costs (attended → charged; no-show → charged only under `forfeit_credit`). Entries use keys `correct:<bookingId>:<n>`; a re-charge prefers the original bucket, else any eligible one, else the correction is refused (nothing changes). A staff `restoreBookingCredit` is final (never re-charged). Correcting to attended cancels the open no-show fee task; back to no-show reopens the same task. Audit `booking.attendance_correct`. |

### Authorization
- `schedule.manage` (owner/admin/operations): everything.
- Coaches: roster/attendance/add-athlete on **their own** sessions, athletes in their scope only; their own availability/time off.
- Guardians/athletes: need `booking.create` on that athlete (guardianship `can_book`). Casey (no `can_book`) sees Leo's schedule read-only.
- Kiosk: `schedule.checkin`, today only, check-in only. Exiting kiosk mode requires a staff login of the same org.

### Entitlement order
1. Service doesn't require one (`eligibility.requiresEntitlement === false` or `credit_cost = 0`) → free.
2. Staff comp (reason required) → `entitlement_source = comp`.
3. Active/trialing membership on an `unlimited` product version covering the service on that date, not on hold → `unlimited`.
4. Credits: `reserveCredits` (soonest-expiring eligible bucket, row-locked).
5. Otherwise: families get "needs an active membership or available session credits"; staff are told to comp or sell a package.

### Policies & fees
Cancellation policies are fully configurable (Settings → Cancellation policies). The seed policy is labeled **SAMPLE** and is not an approved Teamwork policy. Billing is a separate module, so a `fee` penalty creates an open task (`related_type = 'booking_fee'`, `dedupe_key = sched-fee:<bookingId>`) describing the amount; billing turns it into a charge or waives it.

### Concurrency guarantees
- Session row lock serializes capacity and waitlist decisions (test: 10 concurrent bookings into capacity 1 → 1 booked, 3 waitlisted, 6 rejected, ledger verified).
- Partial unique index `bookings_live_uq` prevents double booking; `bookings_idem_uq` backs idempotency keys.
- Exclusion constraints reject overlapping exclusive-coach / exclusive-room sessions (Postgres `23P01` → `ScheduleConflictError`). Private-slot booking also takes a per-coach advisory lock.

## Google Calendar (`@/lib/calendar`)
- **Source of truth: Teamwork.** Google receives copies of a coach's sessions; nothing is read back from event bodies.
- `queueCalendarSync(tx, sessionId)` runs in the business transaction (create/update/substitute/cancel/generate): upserts `calendar_event_links` as `pending` and enqueues `calendar.sync_session` (dedupe per connection/session/version/status).
- `calendarJobHandlers(tx, factory)` → push (POST), update (PUT with `If-Match` etag) or delete (DELETE; 404/410 = already gone). **Conflict handling:** a 412 (event edited in Google) is resolved by overwriting with Teamwork's version and noting it on the link.
- **Retries:** 429/5xx/network errors throw → job queue exponential backoff (`maxAttempts` 8) and the link records `attempts`/`last_error`; permanent 4xx errors stop and mark the link `error`.
- **Free/busy:** `syncFreeBusy` → `importFreeBusy` replaces `busy_blocks(source='google_freebusy')` inside the window; the slot finder subtracts them.
- **Not configured:** without `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and a valid `CALENDAR_TOKEN_KEY` (or before a coach connects) the default provider factory returns `null`; jobs complete with link status `error: not configured` and no retry storm. Settings shows `<NotConfigured>` naming the missing variables. Internal scheduling is unaffected.
- Idempotent delivery: a job for a link that is already `synced` at the session's current version (or already `deleted`) is a no-op.
- Handlers are registered in `src/lib/jobs-registry.ts` (worker: `pnpm jobs:work`).

### OAuth connect flow (per coach)
Files: `src/lib/calendar/oauth.ts` (protocol), `crypto.ts` (encryption), `tokens.ts` (storage, refresh, disconnect, provider factory), `connect.ts` (callback completion), routes `src/app/api/calendar/google/{start,callback}/route.ts`, action `src/app/(app)/schedule/settings/calendar-actions.ts`. UI: Schedule → Settings → Availability → “My Google Calendar” (every staff member); managers also see all connections under Settings → Calendar sync.

1. `GET /api/calendar/google/start` — staff only (owner/admin/operations/coach). Always for the **signed-in** user; no user id is accepted. Sets an httpOnly, `SameSite=Lax`, 10-minute cookie `tw_gcal_oauth` (path = callback) holding a random nonce, then redirects to Google with `access_type=offline`, `prompt=consent`, PKCE `S256`, and a `state` = base64url(JSON `{user, org, nonce, exp}`) + HMAC-SHA256 (key HKDF-derived from `SESSION_SECRET`).
2. `GET /api/calendar/google/callback` — verifies the state signature (constant-time), expiry, that it belongs to the **current** user + org, and that its nonce equals the cookie's (same browser). Only then is the code exchanged server-side (`client_secret` + PKCE verifier, derived from the nonce with the server key, never sent to the browser). The cookie is consumed on every callback. Redirects back with a short result code only (`?calendar=connected|denied|expired|invalid_state|…`).
3. On success: the coach's dedicated **“Teamwork Hub”** secondary calendar is created (or reused if it still exists; if it was deleted, a new one is created and old links reset), tokens are encrypted and stored, the connection becomes `connected`, upcoming sessions (60 days) are queued for push and a free/busy import (28 days) is queued.
4. **Scopes (minimal):** `calendar.app.created` (create the Teamwork calendar and manage events *only on calendars this app created*) and `calendar.freebusy` (busy/free only, no event details; queried on the coach's `primary` calendar). Granular consent is honored: only push → `sync_direction=push_events`; only free/busy → `freebusy_only`; neither → nothing stored.
5. **Disconnect** (`disconnectCalendar`): a coach may disconnect only their own connection; owner/admin (`integrations.manage`) may disconnect anyone's (operations cannot). The refresh token is revoked at Google (`POST https://oauth2.googleapis.com/revoke`), then the token row is deleted and the connection set `disabled` — local deletion happens even if Google can't be reached (audit + UI tell the coach to remove access under Google Account → Security → Third-party access). The “Teamwork Hub” calendar stays in the coach's Google account; they may delete it.

### Token storage
- Table `calendar_oauth_tokens` (migration `0004_cal_tokens`), one row per connection, separate from `calendar_connections` so status/UI queries can never select a token. Columns: `refresh_token_enc`, `access_token_enc`, `access_token_expires_at`, granted `scopes`, `refreshed_at`.
- AES-256-GCM, random 96-bit IV per value, format `v1.<iv>.<ciphertext>.<tag>`; key = HKDF-SHA256(`CALENDAR_TOKEN_KEY`). The connection id is the GCM additional authenticated data, so tampered bytes or a ciphertext copied to another row fail authentication.
- `CALENDAR_TOKEN_KEY` = 32 random bytes, base64 (`openssl rand -base64 32`). Changing it makes stored tokens unreadable → each connection is marked `error` (“reconnect”) on next use; no crash.
- `getAccessToken` returns the cached access token if it has > 60 s left, else refreshes (`grant_type=refresh_token`, token row locked `FOR UPDATE` when called inside a transaction). A `refresh_token` in the response replaces the stored one (rotation). `invalid_grant`/401 → connection `error` with “Google Calendar access was revoked or expired… reconnect”, grant deleted, audit `calendar.token_refresh_failed`, non-retryable. Network/5xx → retryable, connection untouched. A Calendar API 401 drops the cached access token so the retry refreshes.
- Tokens are never logged, returned to the client, put in audit summaries/before/after, job payloads or redirect URLs; token-endpoint errors surface only Google's error code. Audit events: `calendar.connected`, `calendar.disconnected`, `calendar.token_refresh_failed`.

### Google Cloud console setup (one-time)
1. Google Cloud console → create/select a project → **APIs & Services → Library** → enable **Google Calendar API**.
2. **Google Auth Platform → Branding / Audience (OAuth consent screen)**: app name “Teamwork Hub”, support email, authorized domain = the production domain. User type **Internal** if every coach uses a Teamwork Google Workspace account (no verification needed); otherwise **External** — while in *Testing*, add each coach as a test user (refresh tokens for Testing apps expire after 7 days), then publish; `calendar.app.created` / `calendar.freebusy` may require Google verification for External production apps.
3. **Data access (scopes)**: add `https://www.googleapis.com/auth/calendar.app.created` and `https://www.googleapis.com/auth/calendar.freebusy`.
4. **Clients → Create client → Web application**. Authorized redirect URI: `${APP_URL}/api/calendar/google/callback` (exact match, e.g. `https://hub.example.com/api/calendar/google/callback`; add `http://localhost:3000/api/calendar/google/callback` for local testing).
5. Set on the server: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `CALENDAR_TOKEN_KEY` (`openssl rand -base64 32`), and make sure `APP_URL` is the public origin. Restart, then Settings → Integrations → Re-check.

### Reference docs (checked 2026-10-12)
- OAuth 2.0 for web server apps: https://developers.google.com/identity/protocols/oauth2/web-server
- PKCE (supported by Google's authorization server): https://developers.google.com/identity/protocols/oauth2/native-app
- Calendar API scopes: https://developers.google.com/workspace/calendar/api/auth
- `calendars.insert` (scope `calendar.app.created`): https://developers.google.com/workspace/calendar/api/v3/reference/calendars/insert
- `events.insert` (accepts `calendar.app.created`): https://developers.google.com/workspace/calendar/api/v3/reference/events/insert
- `freebusy.query` (accepts `calendar.freebusy`): https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query

## Locations (multi-site)

Code: `src/lib/locations.ts`; UI: Schedule settings → **Locations** (CRUD + kiosk binding), Billing → Products → **Locations** (product scope).

- `locations` (name, address, timezone defaulting to the facility timezone, active, sort order). Single-location orgs need none: every location column is nullable and "no location" means org-wide.
- Sessions carry `location_id`, resolved at creation: explicit choice → series → resource → service type default (`resolveSessionLocation`). Series, resources and service types each have an optional `location_id`; `updateSession` can change it.
- **Entitlement scope.** `products.location_ids` (empty = every location) with an optional per-membership override `memberships.location_ids` (null = follow the product; `setMembershipLocations`). Credits copy the scope at grant time into `credit_buckets.location_ids` (invoice lines: membership override, else product). `resolveEntitlement` / `reserveCredits` / waitlist promotion / attendance corrections only use memberships and buckets that cover the session's location. When only an out-of-scope membership would have paid, booking fails with a family-safe message, e.g. "Maya Parker's Sample: Unlimited Monthly Membership covers Bloomington sessions only. This session is at Linton. Please ask the front desk about a Linton option." Staff get the same reason plus the comp option.
- **Filters.** Staff schedule (day/week/month) has a Location filter (`?location=`); families get location pills; the public `/classes` page has location pills and shows each session's location; `listSessions` returns `locationId`/`locationName`.
- **Reports.** `attendance` and `utilization` (`locationAware: true`) group by location ("No location" for unassigned) and accept `?location=` (page, chart and CSV export).
- **Kiosk.** `users.location_id` binds a kiosk login (`setKioskLocation`, schedule managers only, kiosk users only). A bound kiosk's roster and PIN check-in list only that location's sessions, and `markAttendance` refuses kiosk check-ins for other locations.
- Seed: Bloomington (everything previously seeded) and Linton (sample room + a Mon/Wed series, future sessions only, no bookings); the sample Unlimited and 2x/Week memberships are limited to Bloomington. Addresses are left empty for Teamwork to fill in.

## Jobs emitted (for other modules)
| Type | Payload | Dedupe key |
|---|---|---|
| `notify.session_cancelled` | `{ sessionId, reason, bookingIds, athleteIds }` | `notify.session_cancelled:<sessionId>` |
| `notify.waitlist_promoted` | `{ bookingId, sessionId, athleteId }` | `notify.waitlist_promoted:<bookingId>` |
| `notify.session_changed` | `{ sessionId, version, changes: ("time"\|"coach"\|"room")[] }` | `notify.session_changed:<sessionId>:<version>` |
| `calendar.sync_session` | `{ connectionId, sessionId }` | handled here |
| `calendar.import_freebusy` | `{ connectionId, from, to }` | handled here |

## Migrations
- `0009_sched_kiosk_pins` — additive: `athlete_checkin_pins` (PK athlete, unique `(org_id, pin_hash)`), `kiosk_pin_attempts` (PK `(org_id, session_key)`).
- `0012_loc_multi_location` — additive: `locations`; nullable `location_id` on `users`, `resources`, `service_types`, `class_series`, `schedule_sessions` (+ index `(org_id, location_id, starts_at)`); `location_ids` jsonb on `products` (default `[]`), `memberships` (nullable), `credit_buckets` (default `[]`).

## Seed
Resources (Turf, Weight Room, Assessment Room — exclusive), a SAMPLE policy, four services, five weekly series (Marcus HS 6 AM M/W/F and Tu/Th 4:30 PM; Tess Youth Tu/Th 5:30 PM and Sat 9 AM; a sample Speed Camp), sessions from today−28 to today+21, an evening session today for the kiosk, a full class with a waitlist, a staff-cancelled session, private sessions and a comped assessment, ~290 bookings with attendance history (no-shows, late cancels) on a consistent credit ledger, coach availability and time off. Ethan, Sofia, Liam, Harper and Ava are left without credits/bookings (ledger tests rely on clean slates; Ava demonstrates the "needs credits" path).

## Family screens (words and shape families already know)
See `docs/modules/zp-parity.md` for the full checklist and the list of renamed labels. Presentation only: every action still goes through `bookAction` / `batchBookAction` / `cancelBookingAction` / `rescheduleAction` / `bookSlotAction`, which re-check `booking.create` per athlete.

| Route | What |
|---|---|
| `/schedule` (families) | Day list by default (`view=day` unless `?view=`): date header with arrows, week strip, "Go to date", optional `program` / `location` / `instructor` filters, then `ClassRow`s. Staff keep the week grid. |
| `/schedule/classes/<id>` | Family class detail. Visible under the same rule as the calendar (open scheduled classes, plus any session the family is already in); staff are redirected to `/schedule/sessions/<id>`. |
| `/schedule/reservations` | My Reservations: upcoming reservations and waitlist spots for every family member, Cancel reservation, Reschedule, and a card per family member (credits, membership, check-in PIN). |
| `/schedule/attendance` | My Attendance by month (`?athlete=&month=YYYY-MM`). Uses `attendanceHistory` (enforces `profile.read`). |
| `/schedule/book` (families) | Appointments: appointment type, family member, staff member, date, open times. |

- `ReserveControl` (`_components/reserve-control.tsx`) is the single action for a class for the whole family: one eligible person → direct Reserve; several → a `<details>` "Who is this for?" checklist (`ReservePicker`, posts `batchBookAction` with `mode=partial`, `weeks=1`, and `waitlist=on` only when the class is full). Guardians without `can_book` get no button and the existing explanation.
- The late-cancel rule (`lateCancelRule`) is built from the service's configured cancellation policy and shown in the cancel confirm, on the class detail and on My Reservations.
- The old `?athlete=` parameter on `/schedule` is ignored (links that carry it still work).

## Closing the gym
`src/lib/scheduling/closures.ts`, page `/schedule/closures` (`schedule.manage`), tables from `0045_facility_closures` (`facility_closures`; `schedule_sessions.closure_id`, `.reopened_at`).

- `previewClosure` reads only. `closeGym` cancels each overlapping class that has not started through `cancelSession`, so credits, waitlists and notices follow the normal path. At most 31 days at a time.
- `generateSeriesSessions` inserts closed-day classes already cancelled, so reopening can restore them. `findAvailableSlots` offers no private times inside a closure.
- `reopenGym` restores future group classes with no bookings. It skips ended series and room or coach conflicts (counted in the message), and hands a class to any other closure still covering it.
- A class that was reopened and is cancelled again sends a new notice: the notice key carries the class version once `reopened_at` is set.
- `ClosureBanner` shows closures on the calendar for the dates on screen and on Today for the next 7 days.
