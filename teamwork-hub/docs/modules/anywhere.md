# Anywhere: On Your Own sessions, My Season, Daily 3

Proposed Teamwork functionality (built). It makes the Hub useful on days the athlete is not in the gym.

- Code: `src/lib/anywhere/*.ts`, schema `src/db/schema/anywhere.ts`, migration `drizzle/0020_anywhere.sql` (renumbered by the lead at merge).
- Athlete and guardian pages: `/anywhere` (Sessions tab), `/anywhere/sessions/[id]` (the session in progress), `/anywhere/season` (My Season tab). Nav item "On Your Own".
- Coach pages: `/training/anywhere` (library, assign, completion board, review queue, settings), `/training/anywhere/new`, `/training/anywhere/[id]` (builder). Training tab "On Your Own".
- Cards mounted elsewhere: Athlete Home (`src/components/anywhere/home-cards.tsx`), training overview and athlete training page and load page (`src/components/anywhere/coach-cards.tsx`).
- Seed: `scripts/seed/anywhere.ts`. Tests: `tests/anywhere.test.ts`, `tests/anywhere-pure.test.ts`.

All demo content is synthetic. Sessions are labelled **Sample** and are meant for coaches to edit. No vendor content is included.

## 1. On Your Own sessions

A session has a name, a short description, a type (mobility, recovery, core, speed and agility, bodyweight strength, travel and hotel, pre-game warm-up), minutes, equipment tags (none, band, ball, field), an "under 13" flag and a status (draft, published, archived). Steps are rows that point at the **existing exercise library**: the exercise name, its coaching notes and its demo link (`exercises.video_url`, authorized media only) are reused, and each step adds a plain-text "what to do" and an optional extra cue. Nothing new is copied into the session.

- Coaches, admins and owners (`training.manage`) build sessions. A session needs at least one step before it can be published. Steps are reordered with Up and Down buttons, so the builder works from the keyboard.
- Athletes browse published sessions at `/anywhere` and filter by the time they have (10, 15, 20 minutes) and what they have with them.
- The line "Stop if anything hurts and tell your coach or a parent." is on every session card, on the session page and in the builder (`SAFETY_COPY` in `common.ts`).
- **Under 13**: an athlete younger than 13, or with no birthday on file, only ever sees sessions with "Suitable for athletes under 13" ticked. This applies to the library, direct links, assignments, the game-day warm-up and to a coach finishing a session on the athlete's behalf.
- **No health-based recommendations.** Nothing in this module reads wellness answers, soreness or pain reports, or injury notes. The library order is by length and name. A test adds a severe pain report and checks that the output does not change.

### Finishing a session

The athlete ticks steps and taps Finish, with optional minutes and effort (RPE 0 to 10). The result is its own row in `anywhere_completions` (never a workout or a booking), with a snapshot of the session title and type.

- **Idempotent**: the device makes a `clientKey` when Finish is tapped. `(org_id, client_key)` is unique, so a retry returns `duplicate` and writes nothing. Four racing retries produce one row (tested).
- **Streak and XP**: `src/lib/engagement/sync.ts` reads completions as a new activity source. A completion makes its facility-local ISO week active, and earns the new XP kind `on_your_own_completed` (default 10, lower than a gym session at 20 or a logged workout at 15, configurable under Settings, Engagement). The `xp_events_kind_ck` CHECK is replaced in this migration to allow the new kind.
- **Load**: only when BOTH minutes and effort are given, one `activity_sessions` row is written with `source = 'on_your_own'` (`kind = 'training'`). With one or neither, no load row exists. Missing is never zero.

### Assignments

A coach assigns one session, or "any session of a type", a number of times inside a date window (up to 60 days), to an athlete or a group. Example: any mobility session, 2 times, Monday to Sunday. The same rule as habits applies: a coach can only assign to athletes and groups in their own scope.

- Athlete Home shows "On your own this week" with progress and a Start button. `/anywhere` shows the same list under "From your coach".
- `/training/anywhere` shows each assignment with completion per athlete, and a review queue of finished sessions ("Mark reviewed"). Coaches only see their own athletes.

### Poor connectivity: what is and is not offline

The training logger's service worker (`public/training-sw.js`, scope `/training/today`) was **not** extended. Widening its scope and caches to a second area would put the existing offline suite at risk, so this module uses save-and-retry instead.

| Works without a connection | Needs a connection |
|---|---|
| A session page that is already open: ticking steps, entering minutes and effort, tapping Finish | Opening the library or a session for the first time (no pages are cached offline) |
| Ticks survive a reload on the same device (step ids only, in `localStorage`) | Seeing new assignments |
| Finish is saved on the device first, then sent with its `clientKey`. Retries with backoff, when the browser comes back online, and on the next visit to On Your Own | My Season forms and the "How was practice?" form (plain server actions) |

The queue (`_components/anywhere-queue.ts`) stores ids, counts and numbers only: no names, titles or notes. The server (`POST /api/anywhere/complete`) re-checks scope per item and answers `applied`, `duplicate`, `rejected` or `error` so the device knows what to drop and what to retry.

## 2. My Season

Families add the athlete's outside season: team name, sport, first and last day (up to 400 days), then events: game, practice, tournament, travel day, rest day. An event is one day, or weekly on chosen weekdays for the rest of the season. Single days of a weekly event can be skipped.

- **Time zone and DST**: events store a local date, a local "HH:MM" and the facility time zone. Occurrences are expanded with the scheduling module's `seriesOccurrences`, which converts each occurrence on its own, so a 4:00 PM practice stays 4:00 PM on both sides of a DST change (tested for spring and fall).
- **Opponent and location** are free text the family typed. They are shown as typed and are never geocoded or looked up.

### Calendar file upload (.ics)

A family can upload an `.ics` file, or link a calendar by its address (section 7; the earlier "no pasted addresses" rule was reversed by the owner on 2026-12-14). Both go through the same scanner. `src/lib/anywhere/ics.ts` is a bounded text scan:

- Limits: 256 KB, 20,000 lines, 200 events, 2,000 characters per line, 120 characters per text field. Must be UTF-8 and end in `.ics`.
- Only `UID`, `SUMMARY`, `LOCATION`, `DTSTART`, `DTEND`, `DURATION`, `RRULE` (weekly only), `STATUS` and `RECURRENCE-ID` of `VEVENT` blocks are read. Alarms, attachments, URLs, descriptions, organizers and attendees are ignored. Nothing in the file is fetched, followed, included or executed.
- UTC and `TZID` times are converted to facility time. An unknown `TZID` is read as facility time with a warning.
- Events outside the season, cancelled events, and changes to single days of a repeating event are skipped and counted. Unsupported repeats import their first day with a warning.
- The parsed result is **staged** in `anywhere_ics_imports` and shown as a preview. Nothing reaches the season until "Import these". Import is idempotent by UID: the same file again updates the events and never duplicates them. Events with no UID get a stable synthetic one.
- The event type is a guess from the title (practice, tournament, private training, school workout, otherwise game) and can be changed by removing and re-adding.
- **Travel and rest days are never guessed (owner decision, 2026-12-14).** A title that looks like travel ("Bus to the tournament") or rest ("Off day") is imported as the neutral kind **Other**, which blocks nothing and has no check. The preview lists each one with an unticked box: "Looks like travel. Mark as a travel day?". Only a box a person ticks makes a travel or rest day, and the audit entry says how many were marked "by the person importing". A kind set by hand is pinned (`kind_pinned`), so a later import or refresh does not change it, and a refresh never turns an event into travel or rest. `parseIcs` coerces any classifier result of travel or rest to Other, so no import path can write those kinds without a person (tested in `tests/anywhere-calendar-marked-days.test.ts`).

### Logging practice and games into load

After a practice, game or tournament the athlete logs minutes and effort: from Athlete Home ("How was practice?", minutes pre-filled from the event), from the Game Day card, or from My Season (also for something not on the calendar).

- Each log owns one `activity_sessions` row with `source = 'sport'` and `kind` practice or game. That is the same table the load page already reads, so `srpe_load_v1`, `acwr_rolling_v1`, `monotony_v1` and `strain_v1` include outside load **without any change to the formulas**.
- Logging the same event day again updates that row (unique on event and date). Without an event, a one-time key stops a double submit.
- **Missing logs stay missing.** A practice nobody logged adds no row, so that day stays "no data" and lowers coverage, exactly as before. Nothing here writes a zero.
- Logs can be entered up to 30 days back and never for the future (same as existing activity logging).

### Load by origin (`load_origin_v1`)

`loadEntries` now tags every row with an origin. This is a display split only.

| Origin | Rows |
|---|---|
| Gym | Completed Hub workouts, manual "training" entries |
| Sport | `source = 'sport'`, and manual practice or game entries |
| On your own | `source = 'on_your_own'` |
| Other | Manual conditioning or other |

The load page has a new card, "Weekly load by origin": a stacked column chart per ISO week with a numbered legend (legend order is bottom to top), the week total printed above each stack, a text summary with shares, and the usual data table. Series are not told apart by color alone. Tests check that the split adds up to the known session loads, that existing series and ACWR are unchanged when no outside session exists, and that they equal the existing formulas over the new series when one does.

### What coaches see

- Training overview: "Who has a game in the next 48 hours" (games and tournaments from My Season, coach's own athletes only).
- Athlete training page (`/training/athletes/[id]`): "Sport season" with last week through the next two weeks and log status.
- Load page: the stacked chart above.

### Game Day card and In Season link

- On a day with a game or tournament, Athlete Home shows a Game Day card: time, opponent and location as typed, a warm-up suggestion (the shortest published session of type "pre-game warm-up" the athlete may see) and, once the start time has passed, a "log it" form.
- **In Season**: when the organization turns on "Mention the In Season membership" (`organizations.settings.anywhere.showInSeasonOption`, default **off**, owner and admin, audited), an active season shows an informational link that opens a new message to the front desk. Staff handle it through the existing member request flow. Nothing in this module creates a request or changes a membership (tested).

## 3. Daily 3

A compact card on Athlete Home with up to three coach-assigned habits due today, from the **existing** habit tables (`habits`, `habit_assignments`, `habit_checkins`) through `habitSummaries` and `checkinHabit`. No new habit tables. One tap marks a habit done for today. Changing a check-in is done on the Habits page.

## 4. Authorization

Everything goes through `src/lib/authz/policy.ts` (`anywhereAccess` in `common.ts` maps capabilities, it grants nothing itself). Every row has `org_id` and every query filters on the viewer's organization.

| Action | Needs | Who that is |
|---|---|---|
| Browse the library, see assignments, completions, RPE and minutes of sport logs, Daily 3 | `training.read` on the athlete | The athlete, guardians with training access, assigned coaches, owner, admin, operations |
| Finish a session, log practice or a game, tick a habit | `training.log` | The athlete, assigned coaches, owner, admin |
| See the season calendar | `profile.read` | The athlete, linked guardians, assigned coaches, staff |
| Add or change the season, upload a calendar file | `profile.read` and `booking.create` | The athlete, guardians who can book, assigned coaches, staff |
| Build sessions, assign | `training.manage` (+ `training.write` on each target athlete) | Coach (own athletes), admin, owner |
| Settings | `settings.manage` | Owner, admin |
| Link, replace, refresh or remove a calendar address | `profile.read` and `booking.create` (the same rule as editing the season) | The athlete, guardians who can book, assigned coaches, staff |
| See the one calendar and the recommended training times | `profile.read` | The athlete, linked guardians, assigned coaches, staff |
| Answer an after-activity check (minutes, effort, self-review) | `training.log`, or `training.log_at_home` for a guardian of an athlete under 13 | The athlete, assigned coaches, owner, admin; a guardian with training and booking access while the child is under 13 |
| Answer the body part of a check (hurt, soreness, tiredness, body spot) | the above, plus the health right the session check-ins ask for | As for session check-ins |
| Read minutes, effort, self-review text, the note for the coach, the All activity record, and the review line | `training.read` | The athlete, guardians with training access, assigned coaches, owner, admin, operations |
| Read hurt, soreness, tiredness and body spots | `health.read` | Not a guardian without health access (Jordan in the demo), not operations |
| Mark a check reviewed, with or without a note | staff, and `training.write` on the athlete | Assigned coaches, owner, admin |
| Workload board | staff; rows limited by `accessibleAthleteIds(..., "training.read")` | Coaches see their own athletes |
| Weekly gym target for one athlete | `training.manage` and `training.write` on the athlete | Coach (own athletes), admin, owner |
| Calendar rules, reminder wording, stale-review days | `settings.manage` | Owner, admin |

Notes:

- **RPE mirrors existing load data.** The load module shows sRPE under `training.read`, not `health.read`, so a guardian without health access but with training access (Jordan in the demo) sees logged minutes and effort. A guardian without training access sees the calendar only: logs are withheld, not shown as empty.
- **Guardians and logging (owner decision, 2026-11).** A guardian may finish an On Your Own session and enter its effort rating for an athlete **under 13**, when their link to that child has **both training access and booking access** (`training.log_at_home` in `policy.ts`, computed by `guardianMayLogAtHome`). Booking access is the existing flag for acting on the child's activity (it already gates editing the season); training access is what lets them see the library and logged effort. Health access is not needed. An athlete with **no birthday on file does not qualify**: unknown age always takes the more restrictive reading, and here that means nobody else logs in the athlete's name (the library restriction for unknown age is unchanged). The permission ends on the 13th birthday.
  - The completion row stores `logged_by` and `logged_as` (`athlete`, `guardian` or `staff`, CHECK constraint). The audit entry reads "Parent logged On Your Own session ... on behalf of an athlete under 13". Coaches see a "Logged by parent: name" badge in the review queue; the family history says "logged by a parent".
  - It is the same completion row and, with minutes and effort, the same `activity_sessions` row as the athlete's own log, so streaks, XP (`own:<completionId>`) and load are identical.
  - Everything else under `training.log` (workouts, habits, practice and game logs) still cannot be done by a guardian.
- Habit values use the existing habit access rules unchanged.

## 5. Data model

| Table | Purpose |
|---|---|
| `anywhere_sessions`, `anywhere_session_steps` | Library. Steps reference `exercises` |
| `anywhere_assignments` | Session or type, athlete or group, window, target count |
| `anywhere_completions` | One finished session. Unique `(org_id, client_key)`. Optional link to its load row |
| `anywhere_seasons`, `anywhere_season_events` | Season and one-off or weekly events. Unique `(season_id, ics_uid)` |
| `anywhere_ics_imports` | Staged calendar upload for preview |
| `anywhere_sport_logs` | Link from an event day (or a one-time key) to its `activity_sessions` row |
| `anywhere_calendar_links` (migration `0040_calendar`) | One linked calendar address per row: label, what is on it, status (pending, active, removed), the address encrypted (`url_enc`), host and a masked 4-character tail for display, the staged preview, fetch times, last error, failure count and backoff |
| `anywhere_season_events.calendar_link_id`, `.kind_pinned` | An event belongs to a season **or** to a link (CHECK: exactly one). `kind_pinned` marks a kind a person chose |
| `anywhere_after_checks` | One row per event day: took part or not, self-review text, played rating, hurt, soreness, tiredness, note for the coach, who entered it, question set version, and the review (`reviewed_at`, `reviewed_by`, `review_note`). Minutes and effort are **not** here: they live in the one `activity_sessions` row through `sport_log_id`. A body spot is a `body_region_reports` row through `body_report_id` |
| `anywhere_training_targets` | A coach's weekly gym-session target for one athlete. No row means the organization default |
| `school_calendars` (migration `0041_school_calendars`) | One shared school or school system per row: name, kind (`k12`, `college`, `other`), school year label, optional page where the dates are published, optional feed address (encrypted, with host and a masked tail for display), last read time, status and message, `archived_at`. Unique per organization on name and school year |
| `school_calendar_periods` | One break or day off: label, first and last day (local dates, inclusive), type (`break`, `no_school`, `early_release`, `other`), origin (`manual` or `feed`), the feed event's UID, `confirmed_by`, `confirmed_at`, `dismissed_at`. CHECKs: a typed row always has the person who typed it; a feed row always has its UID; never both confirmed and set aside; at most 121 days |
| `athlete_school_calendars` | Which athlete goes to which shared school. Unique `(athlete_id, school_calendar_id)` |
| `athlete_school_periods` | Days off typed for one athlete only ("My school isn't listed"): school name as typed, label, dates, type |
| `device_connections` (migration `0042_device_workouts`) | One phone allowed to send an athlete's workouts: provider, the label the family gave the phone, SHA-256 of its token (erased when revoked; CHECK), who consented, in which role, when and to which wording version, when paired, last seen, last sync, and who disconnected it and how (`family`, `staff`, `app`) |
| `device_pairing_codes` | One-time code: SHA-256 of the code, who made it and the consent it carries, expiry (CHECK: at most 10 minutes after creation), when used and the connection it made |
| `device_workouts` | One workout summary. Unique `(org_id, athlete_id, provider, external_id)`. Type from a fixed list (plus the text sent when unknown), start, end, facility-local date, active seconds, average and highest heart rate, active calories, distance, source name. Match state (`unmatched`, `auto`, `person`, `detached`) and at most one target (event day, booking, typed load row, logged workout); who decided; `duplicate_of_id`; `activity_session_id` for the one load row a rating writes, with who rated and as what. CHECKs refuse a zero for any measurement, more than one target, a target on a workout that stands alone, and a load row on an attached workout |

Hand-written SQL at the end of the migration: CHECK constraints for types, statuses, ranges and "exactly one target", plus the wider `xp_events_kind_ck`.

Changes to other modules (all additive): `XpKind` and XP defaults, `loadActivity`/`streakFromActivity`/`xpCandidates` in engagement; `LoadRow.origin` and `loadOrigin` in `science/load.ts`; `load_origin_v1` in the formula registry; nav item and icon; one training tab; mounts on Athlete Home, the training overview, the athlete training page and the load page.

## 6. Gaps and assumptions

- No offline first load of the library or a session (no service worker in this module). See the table above.
- Guardians can finish at-home sessions for athletes under 13 only (see Authorization). They cannot log practice, games or habits for a child.
- An athlete with no birthday on file is treated as under 13 for the library, and as not eligible for parent logging.
- Ticks kept on the device are per session, not per child: a parent of two children under 13 doing the same session should finish one before starting the other.
- Events cannot be edited in place: remove and add again. Only weekly repeats are supported.
- A title the scanner does not recognise is still filed as a game (this was so before linked calendars). For a linked calendar the kind of an event can be changed on the calendar page (it is then pinned); for an upload, remove and add again. A wrong "game" would put a "no gym on game day" rule and a primer lift on the wrong days until it is changed.
- XP is not removed if a completion is later deleted (same as the rest of the XP ledger).
- No reminders or notifications are sent for assignments or games. The one reminder in this module is the after-activity check reminder (section 10), off by default.
- The warm-up suggestion is the shortest published pre-game warm-up. There is no per-sport choice.
- Point value (10) and the sample sessions are starting points for the owner and coaches to confirm.

## 7. Linked calendars

Owner request (2026-12-14): the athlete shares a link to their practice schedule, games, private training sessions and school workouts. Code: `src/lib/anywhere/calendar-fetch.ts` (the fetcher), `calendar-links.ts` (staging, sync, refresh job), `calendar-demo-feed.ts` (sample feed for demo mode), page `/anywhere/calendar`.

**Flow.** Paste the address (`https://` or `webcal://`), give it a label and say what is on it (team schedule, private training, school workouts, mixed). The Hub reads it once and shows a **preview**: how many events by kind, the first events, warnings, and any travel or rest look-alikes as unticked boxes. Nothing reaches the calendar until "Add these to the calendar". An unconfirmed preview is dropped after 24 hours. At most 6 links per athlete.

**Fetching is the only outbound call in this module, and it is built as a guard first:**

- https only (`webcal://` is read as https), port 443, no user name or password in the address, host must be a public DNS name.
- The host is resolved by the Hub. Every address it resolves to must be public: loopback, private, link-local, carrier-grade NAT, multicast, reserved, documentation and cloud-metadata ranges are refused, as are their IPv6 forms (mapped, NAT64, 6to4, Teredo, unique local).
- The connection goes to the address that was checked, so a name that changes its answer between the check and the connection (DNS rebinding) cannot reach an inside address. TLS still checks the certificate against the host name.
- At most 3 redirects, each validated and resolved again. No cookies, no credentials, no referrer, one honest user agent (`TeamworkHub-CalendarLink/1.0`).
- 10 seconds for the whole chain. Reading stops at 256 KB, the same limit as an uploaded file. Only `text/calendar` or `text/plain` is accepted.
- Nothing inside the file is followed. The text goes to `parseIcs` with its limits.
- The fetcher is an injected function (`makeCalendarFetcher(resolver, requester)`). Tests use fakes; the default fetcher under vitest throws, so a test cannot reach the network by accident.

**The address is a secret.** Calendar addresses carry a private token. The address is encrypted at rest with AES-256-GCM under a key derived from `CALENDAR_TOKEN_KEY` (the same variable the Google Calendar tokens use, with its own HKDF label so the two keys differ). It is never logged, never put in an error or an audit summary (audits name the label only), and never sent back to the page: after saving, people see the host and "ends in" a masked 4-character tail. Without `CALENDAR_TOKEN_KEY` the page shows an honest "not configured" state, file upload keeps working, and the demo seed skips the links.

**Sync.** A link owns its events (`calendar_link_id`). Each read covers a rolling window of 30 days back and 180 days ahead. Sync is idempotent by UID: new events are added, changed times are updated, future events that left the feed are removed. A past event day that has a log or a check is never deleted. A pinned kind is kept.

**Replace and remove** are audited (`anywhere.calendar_link.replace`, `.remove`). Replacing shows a preview of the new address first. Removing erases the address and the staged preview (CHECK constraint), deletes events with nothing logged, and keeps the label for days that were answered. Linking the same calendar again takes those days back by UID, so an answered day is not offered a second check and its load is not counted twice.

**Refresh.** The scheduled job `anywhere.calendar.refresh.nightly` (Settings > Scheduled jobs: "Linked calendars") reads each active link about once a day (not sooner than 20 hours after the last read), oldest first, at most 120 requests per run; the rest wait for the next run. After a failed read the link waits 6, 12, 24, 48 hours and so on, up to 7 days, and the page shows the last error in plain words while the events already on the calendar stay. "Refresh now" does one link and is limited to once every 10 minutes per link.

**Demo mode.** Addresses on `calendar.example` (a name reserved for documentation that cannot exist on the internet) are answered by an in-process generator, only when `APP_MODE=demo`. Seeds and browser tests use these and never open a connection.

**Not verified.** No real provider's feed (Google, Apple, TeamSnap, GameChanger, school systems) has been read. The rules are tested with fakes only. See Gaps.

## 8. One calendar

`/anywhere/calendar` (athlete and guardians) and the coach's athlete training page show the same calendar from `athleteCalendar` in `calendar.ts`: outside events by kind, Teamwork bookings, and the recommended training times.

- Month grid on wide screens, agenda list as the default on a phone; week navigation; today is marked in words.
- Every kind is written out ("Practice", "Game", "Teamwork", "Recommended"), never shown by colour alone. Everything is reachable by keyboard; the month's day numbers are links that open that week as a list. axe checks run in the browser spec.
- Times are facility-local, as in My Season.
- A finished outside event shows its check state (open, answered, cancelled, did not go) to people with `training.read`. Answers never appear on the calendar.

## 9. Recommended training times (`training_slot_recommendation_v1`)

A named, deterministic calculation in the formula registry (`src/lib/science/formulas.ts`), code in `src/lib/anywhere/recommend.ts`. It looks at the next 14 days and proposes days and actual bookable Teamwork sessions, each with a one-line reason.

**Inputs are the schedule only**: outside events, existing Teamwork bookings, bookable sessions and the rules. It does not read wellness answers, soreness, pain reports, injury notes or load numbers. A test files a severe pain report and checks that the output does not change. Every screen that shows a recommendation says: "Based on the schedule only. It does not look at how anyone feels and it is not clearance to train. Nothing is booked for you." The app never diagnoses and never clears anyone to train.

**Nothing is created.** No booking, charge, member request or message (counted in tests). A recommended session links into the existing booking flow; when no session fits, the card links to the existing "message the front desk" page.

**Hard rules** (a day that breaks one is never recommended):

1. No gym on a game day or tournament day.
2. No gym on a day a person marked as a rest day or a travel day (section 2: these exist only when a person marks them).
3. Not a day that already has a Teamwork booking.
4. Not a day that would make more days in a row with activity than the limit (sample default 6).
5. A session must leave the minimum gap around that day's outside events (sample default 3 hours; an event with no end time is assumed to last 120 minutes).

**Ranking** inside a week, most important first:

1. a day with a bookable session that keeps the gap;
2. a **primer day**: the day before a game or the first day of a tournament (owner decision, 2026-12-14: training the day before a game is encouraged);
3. a day with nothing else on. A primer day gets this point too, so a practice on that day does not mark it down;
4. the day furthest from other gym days of that week;
5. the earlier date.

Before all of these: a day with no fitting session, whose outside events leave none of the hours sessions usually run, goes below every other day, primer days included. If it is still picked because nothing better is left, it is labelled "Tight day" instead of "Best fit that week" or "Also fits".

So a primer day beats every other day of the same kind, but a primer day with no session to book ranks below any day that has one, and the hard rules above always win over a primer day. With two games on consecutive days, the day before the first is the primer day (the day between is a game day).

**Primer lift label.** A recommended primer day carries the text badge "Primer lift" on the recommendation card and on the calendar, and its reason reads "Primer lift: the day before Saturday's game." A Teamwork session already booked on such a day shows the same badge; that is worked out when the calendar is read (no column on bookings), and a waitlisted booking does not get it. The label text is fixed. The owner switch "Recommend a primer lift the day before a game" (default on) turns the ranking and both badges off.

**How many.** Up to the weekly target (organization default, sample value 2, or a coach's target for that athlete) minus what is already booked that week. Other days that fit are listed as alternatives, primer days first.

**Settings** (`/settings/calendar`, owner and admin, audited): primer switch, minimum gap, days in a row, weekly target, and the optional school-day time (empty means off; see section 12). Until someone saves, every value is labelled a sample value.

**Optional school-day rule.** When the owner has entered a time, an athlete linked to a K to 12 school calendar is not offered sessions that start before that time on a school day. It filters sessions only; it never rules a day out. Section 12 has the detail.

## 10. After-activity check

After each outside event (practice, game, tournament, private training, school workout) the athlete is asked how it went. It replaces the old "How was practice?" form and keeps its load behaviour. Code: `after-check-questions.ts` (the questions, one file, `AFTER_CHECK_VERSION`), `after-check.ts`, `after-check-reminder.ts`; pages `/anywhere/check/<event>/<date>` and `/anywhere/checks`.

- **Questions**: did you take part (yes, it was cancelled, I did not go); minutes; effort 0 to 10 (the session RPE scale); what went well; what to work on; for a game, how you feel you played (1 to 5); did anything hurt (with the existing body map spot); soreness 0 to 10; tiredness 1 to 5; anything the coach should know.
- **Window**: shown on Athlete Home for 48 hours after the event ends (owner setting). Later entry stays possible from the calendar for 30 days.
- **Nothing is stored twice.** Minutes and effort go to the one `activity_sessions` row for that event day (source "sport"), the row the old form wrote, so session load, ACWR, monotony and strain need no change. A body spot goes to the existing body map, which also opens the existing coach review task for a pain report. The rest is one `anywhere_after_checks` row. Unanswered is NULL, never 0. "Cancelled" and "did not go" write no load row and remove one logged earlier for that day. Every scale has a CHECK constraint.
- **Load mapping**: private training and school workouts are filed as activity kind "training" with source "sport", so they land in the existing "Sport" origin of `load_origin_v1` (outside Teamwork). The split by kind is in the trends table on `/anywhere/checks`.
- **Who sees what**: effort, minutes and self-review text follow `training.read`; hurt, soreness, tiredness and body spots follow `health.read`.
- **Under 13**: a guardian who meets the existing `training.log_at_home` rule may answer for the child. It is stored and shown as "Logged by a parent". **Awaiting owner confirmation** (DECISIONS.md).
- **Reminder**: off by default. When an owner turns it on, an hourly job (`anywhere.aftercheck.remind`, only created for organizations with the reminder on) writes at most one message per athlete per recipient per day, once the last outside event of the day is over and a check is still open. It goes through the existing messaging path (`routeForAthlete`, `systemSend`, `createDeliveries`), so consent, quiet hours, STOP and "not configured" apply as for every other automated notice. The wording is sample text until the owner edits it. Tests and seeds send nothing.
- **Athlete history and trends**: `/anywhere/checks` has the open checks, a week-by-week trend as a data table, and the sent checks.

## 11. All activity, the workload board and coach review

Owner clarification (2026-12-14): the feature is mainly for **tracking**: one record of everything the athlete is doing, the workload it adds up to, and proof that a coach is looking. Code: `src/lib/anywhere/activity-record.ts`, components in `src/components/anywhere/activity-cards.tsx`.

**All activity** (`/anywhere/activity` for the athlete and guardians; `/training/anywhere/workload/<athlete>` for coaches). One list, newest first, of:

- Teamwork sessions: gym load rows (session check-ins, finished workouts), and attended bookings on days with no gym load row (minutes and effort "not recorded");
- On Your Own sessions;
- outside events, each joined to the one load row its check or log wrote, so nothing is listed twice.

Each line has the type, where it came from, minutes, effort and session load where both exist. An outside event nobody answered is listed as **Not answered** with no numbers. The week's totals are split by source (Teamwork, Outside Teamwork, On Your Own) with counts, and say "6 of 8 answered". Loads come from `weeklyLoadByOrigin` (`load_origin_v1`); a test checks that the week's load equals what the load screen counts. **No new formula was added.** A total with something missing is marked "at least", and a week with nothing known reads "Not known", never 0.

Needs `training.read`. The record carries no health answer at all (hurt, soreness, tiredness and body spots stay on the check, behind `health.read`), so a guardian without health access sees the same list as one with it.

**Guardian weekly view.** The same page: pick a week, see that week's list, the totals by source, how many checks were answered, and which ones a coach reviewed. It is read only. Opening it sends nothing and marks nothing (tested by counting jobs, message threads and reviewed rows).

**Coach workload board** (`/training/anywhere/workload`, staff only). One row per athlete in the coach's own scope for this week and last week: Teamwork and outside counts, minutes, session load, share of load from outside Teamwork, checks answered against due, checks waiting for review, and the existing load flag. The flag is `loadAlerts` from the load module (`acwr_rolling_v1` against the limits set there) and the row links to the existing load screen; nothing is duplicated. Sort by name, load, minutes, outside share, unanswered or unreviewed (unknown values last); filter "Has unreviewed checks". States are text with an icon, never colour alone. Athletes with nothing on record in the two weeks are not listed, and the page says how many.

**Review state: truthful only.** A check is reviewed only when a signed-in staff member with `training.write` on that athlete presses "Mark reviewed" (one check) or "Mark all reviewed for this week" (one athlete, one week), with an optional note of up to 300 characters. The row stores who and when; each one is audited (`anywhere.after_check.review`; the note text is not in the audit summary). The athlete and guardians then see "Reviewed by <coach first name> on <date>" and the note, on the check, in the sent checks table and in All activity. There is no automatic review, no "seen" on page load, and a database CHECK refuses a review with no reviewer or a note with no review. If the athlete changes the answers afterwards, the review and note are cleared and the check waits again. With "mark all", the note goes on the newest check of the week so the athlete reads it once.

Unreviewed checks that have waited longer than a number of days (owner setting, sample default 3, labelled sample until saved) come first in the coach queue with a "Waiting since" badge. Pain and body-spot answers keep their existing alert path (the body map review task) and their health access rules.

**Watch and tracker workouts** are on this record too: beside the practice, game or session they were recorded during, or as their own line. See section 13.

## 12. School calendars and days off

Owner request (2026-12-14): athletes come from several school systems and colleges with different breaks, and the calendar should show each athlete's school breaks. Code: `src/lib/anywhere/school-calendars.ts`; pages `/settings/schools` (staff), `/training/anywhere/schools` (staff planning list) and the "My school" card on `/anywhere/calendar`.

**Where dates come from.** Only two places, and both end with a person:

1. A staff member types a range by hand (most districts publish a PDF). The row records who typed it.
2. A staff member pastes the school's calendar feed link. The feed is read with the same guarded fetcher and the same bounded parser as an athlete's linked calendar (section 7); there is no second fetcher. Every all-day event that does not repeat is held as an entry waiting for staff. Titles that look like days off (no school, break, recess, holiday, closed, teacher work day, early release) go to a "Waiting for you to confirm" list, ticked; other all-day events (a concert, a board meeting) sit in a second, closed list, unticked. An e-learning or remote day is a school day and is never suggested. Nothing is visible to anyone else until a staff member confirms it, and the row then records who.

No school's real dates are in the code, the seed, the tests or these docs. The demo uses "Sample County Schools" and "Sample College" with dates relative to today.

**The daily refresh** is part of the existing "Linked calendars" job (no new job). For each school feed read more than 20 hours ago it: moves the dates of entries already confirmed (the label and kind a person chose stay); adds new all-day events as waiting entries; drops waiting entries that left the feed. It never confirms anything, never touches a typed row, and keeps a confirmed entry whose event left the feed until a person removes it. An entry a person set aside or removed stays set aside for as long as the event is on the feed, so the next read does not bring it back. A failed read changes nothing and shows its reason on the settings page. "Read the feed now" is limited to once per 10 minutes. At most 30 school feed requests per run.

**The feed address is a secret** in the same way as a linked calendar: encrypted with the `CALENDAR_TOKEN_KEY` derivation, never in logs or audit summaries, shown as host and last four characters. Without the key the feed box says it is not set up; typing dates by hand still works.

**Who manages** (`schedule.manage`: owner, admin, operations): add, edit and archive a school; type, change and remove days off; link, read and remove a feed; confirm or set aside feed entries. All audited. Archiving takes a school off every calendar and off the pick list without deleting anything.

**My school** (same place as the linked calendars). The athlete, a guardian who may edit the season, or staff with that right picks one or more schools from the shared list (at most 4; a college athlete picks a college; school plus a co-op is two). The school id from the form is looked up inside the viewer's organization and must not be archived. "My school isn't listed" lets them type the school's name and date ranges that apply to that athlete only (at most 30). Staff see the typed school names with counts (no athlete names) under "Schools families typed in" and can make one a shared calendar: its ranges become shared entries confirmed by that staff member, the athletes who typed them are linked, and the typed copies are removed.

**On the calendar.** A day off shows as all-day text across the whole range, for the athlete, guardians and coaches: "No school: Fall break (Sample County Schools)", "Early release: Conferences (Sample County Schools)". In the month grid it is a dashed-border chip with the words "No school" or "Early release" and the label, and it is in the day link's accessible name. Never colour alone. A day off is not an activity and not a rest day, and it does not change bookings.

**Weekly tags.** In "All activity" and on the coach workload board a week with break or no-school days on Monday to Friday carries a text tag: "No school: Fall break (3 days)".

**Staff planning list** (`/training/anywhere/schools`, `reports.operational`): confirmed entries starting or running in the next 8 weeks, by school, with the number of linked athletes. Counts only, no names.

**The one rule that uses it** (section 9, off by default): "On school days, do not recommend sessions that start before HH:MM". It has no default time; it is off until the owner enters one at `/settings/calendar`. It applies only to an athlete linked to a shared K to 12 calendar. A school day is Monday to Friday that is not a confirmed break or no-school day on that athlete's calendar (shared or typed for them). On a day off the rule is lifted and the reason says so: "No school that day (Fall break), so daytime sessions are included." Early release is informational only. A day off never rules a day out, is never a rest day and does not affect the Primer lift. Recommendations still read the schedule only.

### Gaps for sections 7 to 12

- **Reading a real provider's feed is not verified.** Only fakes and the built-in sample feed have been read. Redirect chains, content types and time zone forms of real providers may need adjustment.
- At most 200 events per read (the scanner's limit); changes to single days of a repeating event (`RECURRENCE-ID`) are skipped and counted; only weekly repeats.
- An event with no end time is assumed to last 120 minutes for the gap rule and for when its check opens.
- The "days in a row" rule can leave no day for an athlete who has something on every day; the card then says so and offers the front desk link.
- The reminder fires once per event day. For athletes aged 13 to 17 the guardian is reminded although only the athlete can answer (open question for the owner).
- The note for the coach on a check is treated as self-review text (`training.read`), not as a health answer (open question for the owner).
- An attended Teamwork session is on the record even with no effort logged; a booking that was never marked attended is on the calendar but not on the record.
- The workload board reads all athletes in one set of queries; only athletes with a watch are read one at a time. It has not been load tested.
- No CSV export of checks or of the activity record.
- School calendars (section 12): no real school's feed has been read; a break longer than 121 days (a summer) must be typed as more than one entry or is read as its first day from a feed; the school-day rule knows nothing about a school's hours, half days or e-learning days.

## 13. Watches and trackers: the receiving end

Owner request (2026-12-14): connect Apple Watch first. Apple Health can only be read by an app on the athlete's iPhone, so the Hub's part is a receiving end: a page where a family agrees and gets a pairing code, an API the phone app posts workouts to, and the rules that keep one activity from being counted twice. **The iPhone app is written (`teamwork-hub-ios/`) but has never been built or installed.** No real phone or watch has sent anything; every workout in tests and in the demo is made up. Fitbit, Garmin, Google Health and Samsung Health are names in the provider list and nothing more.

Code: `src/lib/anywhere/device-common.ts` (names, limits, consent wording, the owner switch), `devices.ts` (who may connect, pairing codes, tokens, disconnect, delete), `device-ingest.ts` (validation and storing), `device-match.ts` (the pure matching rule), `device-workouts.ts` (matching on the record, attach, detach, rate, read models), `device-reconcile.ts` (two hooks the after-activity check and the practice log call), `device-http.ts` and `device-route.ts` (the phone API's shared pieces). Pages: `/anywhere/devices`, `/anywhere/devices/workout/<id>`, a card on `/settings/calendar` and on `/training/anywhere/workload/<athlete>`. The phone contract is `docs/DEVICE-API.md`.

**Scope: workouts only.** One summary per workout: activity type, start, end, active duration, average and highest heart rate, active calories, distance, the name of the watch or app. Sleep, resting heart rate, heart rate variability, heart rate samples, routes and body measurements are not read from the request and have no column to go into. A test sends them and checks the stored row's column list.

**The owner switch.** "Families may connect watches and trackers" on `/settings/calendar` (owner or admin, audited), **off** until someone turns it on. While off: the Watch page says "Not turned on at this gym yet" and offers no consent form, no pairing code can be made, pairing with a code made earlier answers `not_enabled`, and syncing answers `sync_paused`. Nobody is disconnected and nothing is deleted, so turning it back on resumes where it stopped. A phone can still ask who it is connected for and can still unpair.

**Who may connect** (`deviceAccess`), by the athlete's age on the gym's local date:

| Athlete | Who gives consent and gets a code |
|---|---|
| 18 or older | the athlete |
| 13 to 17 | the athlete, or a parent or guardian |
| under 13, or no birthday on file | a parent or guardian only |

A guardian must be able to see training, book and sign forms for that athlete (the same three rights the season editor asks for). Staff can never connect a watch for someone. The consent wording is **sample text** (`DEVICE_CONSENT_POINTS`, version `sample-2026-12-15`), labelled so on the page; the tick box is required and the server refuses a request without it or with a wording version other than the current one. The pairing code and the connection it creates both record who agreed, in which role, when, and the wording version.

**Pairing code.** 8 characters shown as `XXXX-XXXX` from an alphabet without look-alike characters, valid 10 minutes, single use, stored as a SHA-256 hash. Shown once in the browser as text, as a `teamworkhub://pair?code=...&hub=...` link and as a QR picture of that link (made on the server with the `qrcode` package already in use; nothing is fetched). A new code ends the previous unused one; at most 6 an hour per athlete; at most 3 phones connected per athlete. The audit entry for a code never contains the code.

**The phone's token.** 32 random bytes, shown to the phone once, stored as SHA-256. Disconnecting erases the hash in the same statement (a CHECK refuses a revoked row that still has one). Unknown and revoked tokens get the same answer.

**Two ways to stop**, as two separate actions:

- **Disconnect** (one phone): new workouts from that phone stop at once; workouts already received stay. The athlete, a guardian who may connect, an owner or admin, or the phone itself.
- **Disconnect and delete watch data** (the whole athlete, behind its own tick box): every phone is disconnected, unused codes are ended and every watch workout for that athlete is hard-deleted. What a person typed stays: an event's check or log is untouched, and where someone had rated a watch workout the effort they typed is kept on a load row whose minutes are now empty, so its load reads "not known" instead of disappearing or turning into a zero. The person who could consent, or an owner or admin (for a family's deletion request).

Both are audited with counts and no workout data.

**Storing.** Each item in a batch is checked on its own and gets its own result; one bad item never loses the rest. A workout is identified by athlete, provider and the phone's id, so sending it again changes nothing, two phones can send the same one, and a changed workout is updated in place. Ids in `deleted` remove the Hub's copy (and the load row that existed only for it). A zero for heart rate, calories or distance is refused, in code and by CHECK, so a zero can never stand in for "not known". Limits and error codes are in `docs/DEVICE-API.md`.

**Matching (`device_workout_match_v1`, in the formula registry).** On the gym's local day the workout started:

- A **timed item** is an outside event with a start and an end, or a Teamwork session the athlete is booked into or attended.
- The workout **overlaps substantially** when the time they share is at least **50% of the shorter of the two** and at least **5 minutes**.
- It is attached **automatically only when exactly one timed item overlaps substantially** and no event with a start and no end could be the same stretch of time (using the two hours the calendar already assumes for such an event).
- It is **offered to a person, never attached automatically**, when two or more timed items overlap, when an event with a start and no end overlaps by that assumed length, and, when nothing was attached, for everything else on that day that has no time: an untimed event, a line someone typed, an On Your Own session, a Teamwork load row on a day with no booking. The page asks "Was this Ava's practice?" with one button per candidate and "No, it was something else".
- Something with no time does not stop the automatic match with the one timed item.
- No health value is read by the rule.

A sync re-applies the rule to the days it touched and to the last 30 days, because the calendar may have changed since the last sync. It never changes what a person decided: `person` (attached by a person) and `detached` (a person said "something else") are left alone, and a workout a person has rated is never attached by the rule; it is offered instead. A person can clear their answer to hand the workout back to the rule.

**Nothing is counted twice.** The rules, each with a test in `tests/devices-matching.test.ts`:

| Situation | What happens to load |
|---|---|
| Workout attached to an event day, a booking, a typed line or a logged workout | It **never** has a load row. The line keeps the minutes and effort a person typed; the watch's minutes are shown beside it ("Watch: 58 min") |
| After-activity check for an event with a watch workout attached | The minutes box is prefilled from the watch, marked "from the watch", and can be changed. What is submitted is what counts |
| Workout on its own, not rated | Listed in All activity as "Recorded by Apple Watch", minutes from the watch, effort "Not answered", load not known. No load row |
| Workout on its own, rated (one question, 0 to 10) | Exactly one `activity_sessions` row: source `device`, minutes from the watch, effort typed. Rating again changes that row |
| Rated workout, then a person attaches it to an event | Its row becomes the event day's one load row if the event had none; otherwise it is removed and the event keeps its own |
| Rated workout, then someone answers the check for an event at the same time | The watch entry is attached to that event day and its own row is removed (`absorbRatedWorkoutsIntoEventDay`) |
| Check changed to "did not go" or "cancelled", or the event or booking goes away | The workout is released and stands on its own again |
| Two recordings of the same stretch of time (two apps wrote the same workout) | The later one is kept as a duplicate of the first and is never listed, matched, rated or counted |
| The same workout sent twice, or by two phones | One row |

While a question is waiting ("Was this your practice?") the workout is listed on its own with its minutes, so that week's minutes can include both it and the typed line it may belong to until someone answers. Load is not affected: an unanswered workout has none.

The rated row's source is `device`; `loadOrigin` files it under **Outside Teamwork**, so weekly totals, the board and the load screen count it once through the existing `weeklyLoadByOrigin`. No new load formula.

**Where it shows.**

- **All activity** (athlete, guardians, coach's athlete page): a "Watch" mark and "Watch: N min" beside a matched line; an unmatched workout as its own line; the week's totals say how many workouts and minutes the watch recorded and how many are waiting for an answer.
- **Coach workload board**: a "Watch" mark and the watch minutes under each week that has any.
- **Coach's athlete page**: a "Watch and tracker" card with what is connected and who agreed. Owners and admins also get "Disconnect and delete watch data" there; coaches get no button.
- **Guardian weekly view**: the same list and totals as All activity.
- **Honest states**: nothing connected says "No watch is connected for Ava. Nothing is being received from a watch or tracker."; the switch off says it is not turned on; the page and the settings card both say the iPhone app is not in the App Store yet.

**Read access.** Type, times, minutes, distance and the match follow `training.read`. Average heart rate, highest heart rate and active calories follow `health.read`: for anyone without it the read models return `undefined` for those fields and the pages show a sentence instead of the columns. A guardian without health access may still connect the watch and is told what they will and will not see. Attach, detach and rate are for the people who may answer the effort question for that athlete (the athlete, staff who may log their training, a guardian of an athlete under 13), for 30 days.

**The recommendation engine does not read device data.** `recommend.ts` imports nothing from the device files (a test reads its source), and a test compares the recommendations before and after a watch workout with a high heart rate is stored: identical.

**Go-live readiness** has an informational line, "Watches and trackers" (`integrations.watches`): not applicable while the switch is off; needs attention while it is on and the iPhone app is not in the App Store, or the consent wording is still the sample. It never blocks.

**Demo.** `scripts/seed/devices.ts` (part of `pnpm db:fresh`): turns the switch on for the demo organization, connects "Sample phone (demo)" for Ava with consent by her guardian, and sends four made-up workouts from "Sample Watch (demo)": three recorded during events on her calendar (matched) and one morning run on a day with nothing else (unmatched, not rated). All rows are flagged demo and labelled on the page. No real identifiers.

### Gaps for section 13

- **No iPhone app, so nothing is verified end to end.** The API has been called only by tests and by a script acting as a phone.
- The consent wording is sample text. The owner supplies the real wording, and whether a lawyer reviews it is the owner's call.
- Rate limits are in memory per server process, and the per-address ones trust the first `X-Forwarded-For` value like the Hub's other public limiters.
- A workout that crosses local midnight is matched on the day it started.
- An event with a start and no end is only ever offered, never attached automatically.
- A watch workout that was rated on its own, and a line for the same activity typed by hand later with no time, are both counted until a person answers the question the page then shows.
- After "Disconnect and delete watch data", a typed effort for a deleted workout stays as a line with no minutes.
- Disconnecting a phone gives no separate confirmation message: the phone leaves the list and moves under "Disconnected earlier".
- No notification is sent when a question is waiting; it shows on the Watch page and in All activity.
- The workload board shows watch minutes per week, not per day, and has no filter for "has a watch".
