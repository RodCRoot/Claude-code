# Progress log

## Checkpoint 1 — Foundation (2026-10-12)
- Scaffolded `teamwork-hub/` (Next 16.2, React 19.2, Tailwind 4, Drizzle 0.45, Postgres 16, pnpm).
- Full relational schema (~80 tables) across core identity, scheduling, billing/credits, CRM/messaging/jobs, documents/signatures, training, sports science, imports/integrations. Migrations `0000_init` + `0001_integrity_constraints` (exclusion constraints, CHECKs, append-only triggers).
- Auth: hashed opaque sessions, lockout, TOTP MFA path, logout, demo-only role switcher (`/dev/switch`).
- Authorization policy with per-role and per-guardian-link capabilities; 9 tests passing.
- UI kit + responsive shell (sidebar desktop / menu mobile), login, denied, error/loading states.
- Synthetic seed: staff, 3 family structures (2 guardians/2 kids; unrelated same-surname; separated co-parents), adult self-payer, inactive athlete, 10 roster athletes, groups, coach scopes, notes, alerts, tasks, integration rows.

Verified: `pnpm test` (9/9), `pnpm lint` clean, browser login → /today.

## Checkpoint 2 — Lead modules (2026-10-12)
- People: directory/search with coach scoping and contact redaction, person page (contact, athlete profile, guardians with independent permission flags, households, payer accounts, notes by visibility, tasks, tags, kiosk alerts, attendance), unified permission-gated timeline, registration that flags duplicates instead of merging.
- Role dashboards (staff, coach, parent with child switcher, athlete), 13 reports with written definitions + CSV export, Settings (org/branding/policies, users/invites/reset links/roles, TOTP MFA enrollment + staff enforcement, integrations status, audit log), public site, security headers via `proxy.ts`.
- Fix: React 19 form reset wiped user input on validation errors → `ActionForm` submits through a transition.

## Checkpoint 3 — Seven modules merged (2026-10-12)
Built in parallel worktrees and merged: scheduling/booking/kiosk/calendar adapter; billing/payments/ledger/POS; CRM/inbox/messaging/automations/worker; forms/signatures/PDFs; training/logging/weight room; sports science/performance/progress reports; Import Center/Hawkin sync/exports.
Integration fixes during merge: seed ordering + per-test seed scoping, job runner claims only types it handles, per-org source-record uniqueness (`0003`), billing/calendar/export jobs registered with the worker, attendance panel on athlete profiles, body-map review tasks linked to the athlete and stripped of health details (operations can see tasks), table captions contained on mobile, inquiry layout de-duplicated.

Verified (2026-10-12): `pnpm test` 273/273 (19 files, incl. cross-module acceptance paths), `pnpm typecheck` clean, `pnpm lint` clean, `pnpm build` succeeds, Playwright `e2e/` 10/10 (desktop + mobile), training offline-recovery e2e 1/1, browser sweep of every nav route for owner/operations/coach/3 guardians/2 athletes/kiosk with no page errors or horizontal overflow at 390px. Screenshots in `docs/screenshots/`.

## Checkpoint 4 — Hardening wave (2026-10-12)
Merged: security review (10 fixes + tests: coach export scope, export download route, CSV formula injection, cross-org ids, inquiry rate limit, login/MFA enumeration and brute force, admin MFA reset), Stripe Billing + PayPal subscriptions and server-side Venmo checkout (never double-billed: 4 guards), Google Calendar OAuth with encrypted tokens, signer identity step-up (email code / MFA / staff-witnessed) + Unicode PDFs + version-status trigger, observability (redacted logs, optional Sentry), nonce CSP, S3 storage + deletes, restore rehearsal, Dockerfile + private Render staging blueprint (not deployed), `pnpm bootstrap:owner`.
Migrations renumbered after parallel work: 0004 cal tokens, 0005 provider plans, 0006 provider billing guard, 0007 signer step-up, 0008 form version status guard; `drizzle-kit generate` reports no drift.

Verified: `pnpm test` 364/364 (23 files), typecheck/lint clean, production build OK, Playwright against the production build 24/24 (auth/access + CSP sweep for every role, desktop + mobile), training offline e2e 1/1, `/api/health` ok.

## Checkpoint 5 — Product depth wave (2026-10-12)
Merged: scheduling depth (series edits this/following/all with capacity-conflict choices, family multi-athlete and N-week booking, kiosk PIN check-in + PIN-only mode, attendance corrections re-settle credits); training (scoped service worker so athletes can reload offline and keep logging, shared-tablet cache purging, web manifest, accessible drag-and-drop/keyboard program builder; fixed a stuck-queue bug and a post-sync display race); messaging (family communication preferences with immutable consent history, saved segments + approved broadcast campaigns, Postmark/SendGrid/Twilio webhooks for bounces, complaints, STOP/START, threaded replies); custom fields (Settings + person page + list filters + export), report charts with text/table fallbacks, axe accessibility audit (263 violations → 0 across 217 page audits) with app-wide fixes.
Migrations: 0009 crm preferences/campaigns/inbound, 0010 kiosk pins, 0011 custom fields (renumbered at merge; `drizzle-kit generate` reports no drift).
Test infrastructure: vitest hook timeout 180 s and max 4 workers (seeding grew); job-count assertion scoped per org.

Verified: `pnpm test` 455/455, typecheck/lint clean, production build OK; Playwright against the production build 234/234 (auth/access, CSP sweep, axe WCAG 2.1 AA sweep for every role at desktop + 390px) and training offline/builder suite 4/4.

## Checkpoint 6 — Teamwork policies wave (2026-10-12)
Merged:
- **Multi-location:** locations; membership, product and credit scope per location, with a family-facing explanation when a plan doesn't cover a session's location.
- **GoHighLevel adapter:** contacts import, not configured by default.
- **Family message style lint.**
- **Membership policy engine**, from Rod's documented procedures; policies only, no member data:
  - billing on the 1st with a half-month stub;
  - commitments roll to month to month;
  - holds: capped, backdated only to the request date, punch-card makeup;
  - fixed-term In Season memberships;
  - weekly class caps enforced under a row lock;
  - 30-day cancellation notice;
  - automatic family discount;
  - restart nudges;
  - decline classification;
  - Settings → Membership policy.
- **Member requests log** (with suggestions from inbound messages), a read-only membership status page, and a membership audit sweep with a dollar figure for each exception.
- **Staff time clock** (Today card plus kiosk PIN pad) and **payroll:** abnormality flags, estimates, approve/lock, CSV export, Zen Planner paste import.

Migrations: 0012 locations, 0013 GHL integration row, 0014 membership policy, 0015–0016 payroll (and run/time-entry guard triggers), 0017 member requests (renumbered at merge; no drift).
Policy questions for Rod are listed in DECISIONS.md.

Verified:
- `pnpm test` 568/568 (48 files); typecheck and lint clean; production build OK.
- Playwright against the production build: 234/234.
- The axe and CSP sweeps now also cover payroll, `/time`, member requests, the membership audit and the kiosk staff clock. Owner, coach and kiosk passed 180/180 at desktop and 390px.

## Checkpoint 7 — Studio-style redesign (2026-10-12)
Rod asked for the look and feel of Zen Planner (operations) and TeamBuildr (training). Layout and interaction patterns only: no logos, product names or brand colors were copied, and the accent stays configurable per org.
- **App frame:**
  - Dark navy sidebar with icons, grouped Front desk / Members / Coaching / Business.
  - Top bar: member search, a "+ New" menu filtered by capability, and an account menu.
  - Denser components: title-bar cards, striped tables, KPI tiles with an accent bar.
- **Calendar (Zen Planner style):**
  - Week view as an hour grid; day view with one column per coach; month grid.
  - Session roster as a check-in table.
  - Agenda list on phones.
- **Dashboard, People, Billing:**
  - Widget dashboard.
  - Dense member directory.
  - Member profile: header band, info column, tabs.
  - Leads kanban.
  - Ledger-style billing tables with totals.
  - Checkout-style point of sale.
- **Training, Sports Science, Performance (TeamBuildr / AMS style):**
  - Week calendar with group progress.
  - Phone-first workout cards.
  - Dark weight-room board.
  - Program builder with day columns.
  - Leaderboards.
  - Readiness heat table: values shown as text and symbols, not color alone.
- Before/after screenshots at 1440px and 390px are in `docs/screenshots/redesign/`.

Verified:
- `pnpm test` 594/594; typecheck and lint clean; build OK.
- Playwright 252/252: auth, CSP, and axe for every role at desktop and mobile.
- Training offline/builder suite 4/4.

## Checkpoint 8 — Planning brief reconciled (2026-10-14)
Rod's planning brief was checked against the build. Most of it was already implemented; the gaps were filled:
- `docs/REPLACEMENT-PLAN.md`: four separate replacement decisions with cutover criteria; Hawkin capture is not replaceable by this project.
- `docs/HAWKIN-CONNECTORS.md`: every documented Hawkin route evaluated (public docs only; account not inspected).
- `docs/VALIDATION.md`: brief scenarios mapped to the real tests, with gaps listed.
- `DECISIONS.md` opens with the five decisions that change architecture or migration.
- Code: performance trends exclude and disclose points from a different protocol, device, unit or aggregation (`science/comparability.ts`); staff MFA policy extracted and tested, fixing a blank page after login when MFA is required; Hawkin assessment-date, explicit-window, includeInactive and in-place-update behaviour now asserted by tests.

Verified: `pnpm test` 611/611; typecheck, lint, build clean; Playwright 253/253 (now including `staff-mfa.spec.ts`); training offline/builder 4/4.

## Checkpoint 9 — Athlete experience, retention and growth wave (2026-11-11)
Six modules built in parallel worktrees and merged (migrations 0018 to 0023), each with its own `docs/modules/<name>.md`:
- **Retention** (`/people/retention`, win-back, session feedback, milestones): at-risk list with reasons, next steps and an audit of what staff did.
- **Engagement** (Athlete Home on `/today`, `/goals`): XP ledger, levels, weekly streaks in facility-local weeks (holds skipped), badges, goals linked to measured results.
- **Growth** (`/refer`, `/shop`, `/people/referrals`, `/billing/opportunities`): referrals with staff-approved account credit ($50, Rod's decision), shop listings, revenue opportunities.
- **Anywhere** (`/anywhere`, My Season, coach library): at-home sessions that count toward streaks and load; load chart split by origin.
- **Showcase** (`/showcase`, public `/s/[token]`, PDF, `/recap`): consented recruiting page from an allowlist of verified metrics; monthly recaps.
- **Community** (`/display` gym TV board, `/leaderboards`, coach shoutouts, team challenges): display-name consent, revocable TV tokens that can read only the board.

Also in this wave:
- Next.js 16.2.12 to 16.4.6. On 16.2.12 a form could stay on its pending label on phone-size screens after the server had answered (reproduced 4 runs in 5 on "Revoke screen"; the server response was correct every time). 16.4.6 passes 5 of 5; the mobile skip on that test was removed.
- CSP crawl opens a fresh tab every 40 pages and retries an aborted or crashed navigation once.
- `scripts/setup-dev.sh` rebuilds a machine from nothing (verified after a container restart).
- Walkthrough for Rod: https://claude.ai/artifact/QNvGMDEQfbdPhhTUkQrR9h (private to him).

Verified on 16.4.6: `pnpm test` 908/908 (65 files); typecheck and lint clean; migration drift check clean; Playwright full run with one worker 401 passed, 1 skipped (the mobile staff-MFA case, skipped by design), 0 failed; CSP crawl 0 findings for every role (owner 237 pages, coach 116, guardian 85); training offline 4/4.

Not verified: any provider in a sandbox; anything against real Zen Planner, TeamBuildr or Hawkin data. See the "athlete experience wave" list in DECISIONS.md for choices waiting on Rod.

## Checkpoint 10 — Parent screens, camps, bar speed, nightly jobs (2026-11-11)
Four more pieces built in parallel and merged (migrations 0024 events, 0025 vbt, 0026 jobs):
- **Family scheduling and billing in the layout parents know** (`docs/modules/zp-parity.md`): day-first Calendar with week strip, Reserve with a "Who is this for?" checklist, My Reservations, My Attendance, Appointments; My Profile tabs Family, Memberships, Bills (Pay Now, upcoming, history), Payment Methods, Payment History. Presentation only; no business rule changed. Parity is from memory, not checked against the real member site; the checklist of details to verify is in that doc.
- **Camps and clinics sold online** (`docs/modules/events.md`): staff events with sessions, capacity, early-bird and sibling pricing; family registration creates a bill and holds the spot (48 h default); confirmed only when the bill is paid; roster CSV and revenue per event. No waitlist yet.
- **Bar-speed tools** (`docs/modules/training.md`): coach-confirmed estimated maxes, live estimated %1RM in the logger, relative strength for staff with health access, GymAware-style CSV import through identity review. Estimates never appear as measured maxes on boards, showcases or recaps. FMS screen skipped.
- **Nightly jobs** (`/settings/jobs`): referral progress, challenge completion and engagement refresh run from the worker at 2:00 AM facility time; no worker is deployed, so this has only run in tests and by hand.
- **Rod's decisions built:** the new family also gets $50 off their first bill (automatic, one per new account, refund-aware); parents with training and booking access can log at-home sessions for athletes under 13; one TV board for the business.

Verified: `pnpm test` 990/990 (71 files); typecheck, lint, drift check clean; Playwright full run 447 passed, 2 skipped, 3 failed, 10 not run. The 3 failures: two were the CSP crawl following the roster CSV download link (crawl now ignores `a[download]`; rerun 243 pages, 0 findings on both projects) and one login timeout in `anywhere.spec.ts` that passed on rerun (whole spec 8/8, which covers the 10 not run). Training offline 4/4 on a fresh seed. A second uninterrupted full run after these fixes has not been done.

Note: the training offline suite needs a fresh `pnpm db:fresh`; the main e2e run logs Maya's workout for today.

## Checkpoint 11 — Owner tools, wins, journey, check-ins, news watch (2026-11-13)
Five modules built in parallel and merged (migrations 0027 scoreboard, 0028 wins, 0029 journey, 0030 checkins, 0031 newswatch). Each has `docs/modules/<name>.md`.
- **Owner scoreboard** (`/scoreboard`): daily numbers with one definition each and a list behind every number, monthly funnel with targets and a rule-of-thumb bottleneck read-out, class-slot utilisation and payroll share, marketing economics from manual spend, a money view labelled as a management estimate. Coaches have no access.
- **Wins and competitions** (`/wins`): gym-wide competition calendar from My Season plus staff team schedules; wins submitted by families or staff and approved by staff; three consent levels (in-app, TV, public marketing with recorded guardian consent); marketing queue with caption drafts. The app posts nothing externally.
- **Member journey** (`/follow-ups`, Settings → Member journey): onboarding, touchpoints at 6 weeks and 6/12/18/24 months, visit milestones, review/referral asks, hold and offboarding checklists generated from real events with auto-completion; operations checklist; coach weekly scorecard; journey report.
- **Session check-ins** (`/check-ins`): ready check before and after check after each session (readiness, sleep, soreness, pain with body map, session RPE feeding the existing load numbers once, likes/dislikes chips, rating, notes); coach readiness strip; alerts as staff tasks; trends against the athlete's own baseline; kiosk ready check. Replaces the old 1 to 5 feedback form; the old link redirects.
- **News watch** (`/wins/news`, Settings → News watch): nightly fetch of publisher feeds and news search feeds for opted-in athletes and staff-listed alumni; full-name matching only; every clip needs approval by owner/admin before it appears anywhere (Rod's decision, 2026-11-12); headline, source, date and link only. Off by default. Live check on 2026-11-12: Herald-Times 66 current items via news search (titles only); Greene County Daily World 50 current items via its publisher feed; Bedford Times-Mail only 2012 items, so effectively not covered.

Test harness: the a11y sweep opened a browser context per test and never closed it; after about 190 the browser slowed until axe timed out at the same position in three full runs. Postgres lock and slow-query logging showed nothing during the stall. Contexts are now closed.

Verified: `pnpm test` 1177/1177 (79 files); typecheck, lint, drift check clean. Playwright full run before the harness fix: 580 passed, 2 skipped, 2 failed (both the context-leak stall); CSP crawl 0 findings for every role on both projects (owner 304 pages, coach 144, guardian 94, athlete 71). After the fix the whole a11y spec passes 484/484. One uninterrupted full run with the fix in place is still owed.

Known gaps: `/reports/session-checkins` page loads slowly (about 11 s in a11y runs; the query is about 100 ms; cause not found). `journey.spec.ts` at 390px failed once late in a long run and passes on a fresh seed (order dependence suspected, not confirmed). Check-in and journey generators run on page view as well as nightly; no worker is deployed.

In progress: saved payment methods (card and US bank account through Stripe-hosted collection), autopay, membership agreements filled from the plan, one sign-up flow (branch `claude/teamwork-hub-wip-signup`).

## Checkpoint 12 — Sign-up and autopay, Zen Planner import, go-live readiness (2026-11-14)
Merged migrations 0032 signup, 0033 zpimport, 0034 golive.
- **Sign-up and autopay** (`/billing/signup`, `/billing/payment-methods`, Settings → Payments, `/reports/processing-fees`): cards and US bank accounts saved through Stripe-hosted collection, agreements filled from the plan and frozen once rendered, one sign-up flow, Charge now / Retry now. All Stripe calls are mocked; no keys exist. See `docs/modules/payments-autopay.md`.
- **Zen Planner import** (`/imports/zenplanner/*`, webhooks under `/api/webhooks/zenplanner/`): grid-export schemas, discount review, reconciliation, a 20-plan draft catalog. Not yet run against a real export. See `docs/ZENPLANNER-MAP.md`.
- **Go-live readiness** (`/settings/go-live`, Today card for owner/admin): about forty items in eight sections computed on each load; four manual attestations only; one sample-text marker everywhere (`src/lib/sample-text.ts`). See `docs/modules/go-live.md`.
- **Lead lists and UTM**: Source, Interest and Priority pick-lists; old values normalised on read; `/reports/leads-by-source`.
- **Camp and clinic waitlist**: released spots are offered to the first in line for 24 hours (setting); nothing is charged or sent automatically; nightly job `events.holds.nightly`.
- **Coach-entered check-ins** (`/check-ins/<bookingId>/coach`): labelled "entered by coach", replacing a family answer needs a reason and keeps the earlier answer.

Verified after the merge: typecheck, lint and drift check clean; `pnpm test` 1321/1321 (88 files). Full Playwright run (one worker, production build): 642 passed, 2 skipped, 0 failed, including the a11y sweep and the CSP crawl; offline suite 4/4 on a fresh seed.

Tightening pass (same day, no migration): live waitlist offers appear on the family Home and on staff Today, and an expired offer is never shown as live; browser test for a coach replacing a family's answer; UTM on the referral-link form; an Integrations section on the go-live page (PayPal and Venmo, Hawkin, Google Calendar, TeamBuildr, visitor address). The one-off `golive.spec.ts` failure was reproduced (2 in 15) and traced to the test ending while the redirect to `/denied` was still in flight; the test now waits for the redirect (30 of 30). `pnpm test` 1334/1334 (89 files).

Known gaps: families get no email or text about a waitlist offer (no provider), only the Home card; after an offer expires the next family is offered the spot only when a sweep runs (a camps page view, a registration, or the nightly job; no worker is deployed); no setting for which proxy hop to trust; the offline sign-out purge test failed once on 2026-11-13 and has passed every run since, cause unknown.

## Checkpoint 13 — First real Zen Planner export (2026-11-15)
Another session exported the Person and Membership grids into Rod's private Drive folder and loaded Teamwork's draft member documents into the templates (still flagged as sample text). The export was dry-run on a throwaway local database; totals and the fixes it forced are in `docs/modules/imports-exports.md` → "Dry run of the real export". Result: 1,374 people and 15,498 of 15,797 membership rows import; 299 rows (41 people) need staff review. Bills and Attendance grids have not been exported.

Verified: `pnpm test` 1339/1339 (89 files); typecheck and lint clean. Full Playwright run on Sunday 2026-11-15: 646 passed, 2 skipped, 4 failed (two tests at two sizes). Both were weekday-dependent tests, not app faults: the reserve test took the first class on the day even when it was full, and the wins test looked for tomorrow's game in this week's view. Both are fixed and their specs pass; a full rerun after the fix has not been done. Offline suite 4/4.

Pattern worth knowing: three tests so far have failed only on a weekend because the seed is relative to today. Running the suite on each weekday would find the rest.


## Checkpoint 14 — Full-history Zen Planner export, import hardening, weekday sweep (2026-11-16)
Rod's Zen Planner session exported the unfiltered People, Membership and Bill grids (`zp-01`, `zp-02`, `zp-03` in the private Drive folder). They were dry-run on a throwaway local database; totals are in `docs/modules/imports-exports.md`. People 1,696 of 1,698; memberships 15,797 of 15,812; bills 15,422 of 18,709 (151 need a person chosen by staff, 3,135 old paid bills name nobody). What changed because of the real files: Bar Code is the person key on the Person and Membership grids; rows split by a malformed address are put back in line; Paid On Time reads On-Time, Early, Late; `Create Date` is the bill date; an email or birth date picks between people who share a name.

Import hardening from a build agent: each row of a Zen Planner grid commits in its own savepoint, so a row the database refuses is rejected with its reason and the rest commit (other sources stay all-or-nothing); the review step is one decision per person, paged, searchable and filterable, with a bulk "confirm all name-only matches" action; 20,000-row files validate in under 20 seconds and commit in under 45.

Weekday sweep: `scripts/e2e-at.sh "<date time>"` runs the whole Playwright suite with the server clock set to a chosen moment (libfaketime, its own PostgreSQL cluster; nothing in `src/` reads a test clock). Ten runs, Monday to Friday at 10:00 and 20:30 facility time, found no weekday- or time-dependent test. Two failures were unrelated: a sign-in racing a `/denied` redirect (fixed in three specs) and a spec that used Bar Code as its unknown column. One app bug was found by reading: coach assignment dates, the under-13 at-home logging check and the news watch list used the UTC date and were a day ahead during a US evening; they now use the facility date. Month ends were not run.

Not done: the Attendance grid has not been exported yet (nine yearly files are expected, with Bar Code). Re-importing a bill does not refresh its paid amount. An import commit still runs inside one web request.

Verified on the merged branch (2026-11-16): typecheck and lint clean, no schema drift, `npx vitest run` 1373/1373 (91 files), full Playwright 652 passed, 2 skipped, 0 failed (31 minutes).

## Checkpoint 15 — Attendance by Barcode, bill refresh, agreement rules audit, Hawkin key (2026-11-16)
Merged from a build agent: the Attendance grid attaches visits by Barcode and tolerates a bad email or birth date on a row; re-importing a Bill grid updates paid amounts and status on bills already imported (audited, revertible; migration `0035_attend` adds `zp_bills.paid_date`); fixed-term memberships set in Zen Planner to renew into another fixed term are flagged (`renews_into_fixed_term`, 131 in the real file) and listed on the discount review; tests prove hub renewals roll to month-to-month at the committed rate and that the family discount is applied and removed automatically. Family discount eligibility today is "same payer account"; a household-based, tiered rule (10% at two, 15% at three, holds not counting) has been relayed as Rod's decision but is not confirmed or built, and the 4+ rate and timing are unanswered.

Hawkin: an integration key was saved through the secure form; the token exchange works (Americas host) but data calls cannot be made from the cloud session, see `docs/HAWKIN-CONNECTORS.md`. No Hawkin data has been read.

Verified: typecheck and lint clean, no schema drift, `npx vitest run` 1394/1394 (94 files), full Playwright 652 passed, 2 skipped, 0 failed (36 minutes). Still not received: the nine yearly Attendance files.

## Checkpoint 16 — Household family rate (2026-11-17)
The family rate follows the owner's rule, relayed through his Zen Planner session on 2026-11-16: 5% per active member of the household (households come from Zen Planner's Family ID; the payer account plays no part), nothing below two members, every active member gets the same rate, a member on hold neither counts nor receives it, and the whole household is recalculated on every membership event and by the daily job. Counted as active: not started, trial, active, past due. A 25% cap raises a staff task instead of growing without limit. The rate is set on the membership and shows on the next bill issued; issued bills are never re-priced and nothing is prorated. Memberships still billed by Zen Planner do not count and are never repriced. Code: `src/lib/billing/family-rate.ts`; settings `familyDiscountStepPercent`, `familyDiscountCapPercent`.

Open for Rod (`DECISIONS.md`): next bill versus immediate with proration; whether Zen Planner-billed members count during the overlap; the cap value; stacking with another discount. There is no staff screen for moving a person between households.

Verified: typecheck and lint clean, no schema drift, `npx vitest run` 1412/1412 (95 files), full Playwright 652 passed, 2 skipped, 0 failed (36 minutes).

Follow-up (2026-11-17): a current membership still billed by Zen Planner now counts toward the household's head count (setting `familyRateCountsZenPlannerMembers`, on by default, awaiting Rod), so a family moved to hub billing one child at a time keeps its rate. Imported memberships are still never re-priced or billed.

Follow-up (2026-11-17, later): Rod confirmed the 25% cap, no stacking, and moving whole households on one date (relayed). The cap is no longer flagged; the overlap setting still is. A Zen Planner item with Installment Plan "Single Payment" is flagged `single_payment` at import and does not count toward a household's head count (110 of the current items in the real file have no label, 94 of them single payments). Unit tests 1413/1413; the browser suite was not rerun for these two follow-ups.

Decision (Rod, 2026-11-17): the family rate applies to new memberships going forward; nothing existing is switched or repriced, and one-off Zen Planner purchases stay out of the household count. See `DECISIONS.md`.

## Checkpoint 17 — Sibling credit, sales tax, size variants (2026-11-23)
Owner decisions this checkpoint, in Rod's words: a family rate change applies "immediately", with the existing sibling prorated "for a bill credit for the remainder of the billing period" applied to next month's bill and shown as an added perk when a sibling is added; "build sales tax for indiana use, and size variants for inventory".

- **Sibling credit** (migration `0036_credit`): when a household's rate rises mid-period, each existing hub-billed member gets a credit = billed amount × rate rise × share of the period left, taken off their next bill as its own "Family rate credit" row. Nothing is clawed back when the rate falls. Setting `familyRateSiblingCredit`, on by default. Known gaps: an abandoned sign-up does not take the credit back; voiding a bill does not return a credit that came off it.
- **Sales tax** (migration `0037_retail`): one rate in Settings → Payments, default 7.00% Indiana, flagged until an owner saves it; a taxable switch on retail products only, off by default; tax on taxable lines after their share of the bill discount, rounded once per bill, stored with its rate at issue; credits never reduce tax; refunds return tax; `/reports/sales-tax` by issue month with CSV. Which products are taxable is for Rod's accountant.
- **Size variants**: `product_variants` with per-variant stock, optional SKU and price override; a variant must be chosen at the front desk and in the shop; oversell is blocked by row locks. Retail is now sellable in the Family Shop (pickup only), and voiding an unpaid bill returns its stock.

Verified on the merged branch: typecheck and lint clean, no schema drift, `npx vitest run` 1459/1459 (98 files), full Playwright 668 passed, 2 skipped, 0 failed (32 minutes). Still not received: the nine yearly Attendance files; the Hawkin key is saved but unusable from a cloud session (see `docs/HAWKIN-CONNECTORS.md`).

## Checkpoint 18 — Stripe hardening, sandbox round trips, card reader (2026-12-01)
Rod asked for the hub's Stripe integration to be reviewed and built out with his test keys (Billing, Invoicing, Payments, Terminal, Tax). Decisions taken and recorded in `DECISIONS.md`: the hub keeps its own billing engine and its own Indiana sales tax; Stripe moves the money.

- **Fixes:** an unanswered autopay charge or refund is no longer treated as failed (it stays in flight, blocks a second attempt, and is asked again with the same key); every call is pinned to API version `2026-11-18.endive` with a 30s timeout; subscription invoice payments resolve their real PaymentIntent; an existing Stripe Customer is reused; events from the wrong mode are rejected and listed; restricted keys are accepted and their permissions documented.
- **Sandbox round trips** (test mode, `scripts/stripe-sandbox-check.ts`): autopay success, decline and authentication required; processor fee; idempotent replay; partial and full refund; subscription payment and refund; expired checkout; taxed sale; tampered, duplicate and wrong-mode events. Not proven: paying on Stripe's hosted pages (CAPTCHA stops a headless browser) and Stripe's own webhook signing (no dashboard endpoint yet). Not exercised: ACH, disputes, payouts.
- **Card reader** (migration `0038_stripe`): server-driven Stripe Terminal as a payment choice at the front desk and on any open bill; the bill settles only from the verified event. Checked with a simulated reader only. While a bill waits on the reader, offline payment, online checkout and autopay for it are refused.
- **Seed fix:** the demo time-clock data reached into the month meant to show hand-entered payroll when the seed ran on the 1st of a month.

Verified: typecheck and lint clean, no schema drift, `npx vitest run` 1489/1489 (100 files), full Playwright 670 passed, 4 skipped, 2 failed (the seed bug above, `e2e/scoreboard.spec.ts`, which passes 10/10 after the fix; the full suite was not rerun). With Rod: dashboard webhook endpoint and signing secret, one hand-paid hosted checkout, which methods the hosted pages offer, a restricted key, account activation, reader hardware.

## Checkpoint 19 — Phone line: forward, voicemail, missed-call text (2026-12-09)
Rod wants to drop GoHighLevel and move the gym number to his own Twilio account. Texting was already built; the number also takes calls, and he chose: ring his line, then voicemail, then one automatic text to the missed caller whose reply lands in the hub's conversations (no AI answering).

- Twilio voice webhooks (signed, idempotent on the call id), call log `phone_calls`, missed-call text with its own basis `missed_call_reply` (off by default, sample wording, one per number per window enforced by a database constraint, never after STOP, never to a minor), Settings > Phone, Messages > Calls with a server-side recording proxy, two go-live rows. Migration `0039_voice`.
- Owner decisions flagged in `DECISIONS.md`: lawyer to confirm the no-prior-opt-in basis and wording; the text ignores quiet hours; ring time versus his own phone's voicemail; how long recordings stay in Twilio.
- Also fixed: two forms tests that asked for status at the real time against a seed with a fixed day, so signed waivers aged past a year on 2026-12-02.

Verified on the merged branch: typecheck and lint clean, no schema drift, `npx vitest run` 1535/1535 (101 files), full Playwright 684 passed, 2 skipped, 0 failed (33 minutes). Never exercised against a real Twilio account, call or text. Stripe account now shows charges and payouts enabled (read with the test key, 2026-12-09); the hub is still on test keys.

## Checkpoint 20 — Private staging on Render (2026-12-14)
Rod asked for staging ("yes set up staging"). It was created from `render.yaml` as Blueprint `teamwork-hub-staging` in his Render workspace and runs at https://teamwork-hub-staging-po8r.onrender.com.

- **Shape:** one Docker web service that also runs the job worker (`scripts/staging-start.sh`), Postgres 16, a 1 GB disk for uploads, auto-deploy off. `APP_MODE=staging`, `DELIVERY_ENABLED=false`, no email or SMS provider, Stripe test publishable key only. The image starts as root only to hand the disk to the `node` user (`scripts/docker-entrypoint.sh`). Differences from the two-service plan are at the top of `docs/DEPLOY.md`.
- **Access:** every page sits behind a password gate (user `teamwork`, password generated by Render and readable only in its dashboard). The owner invite was created on first boot from `BOOTSTRAP_OWNER_EMAIL`; the link was given to Rod and is not stored in the repo. The bootstrap refuses to run again now that an organization exists.
- **Checked from outside:** `GET /api/health` 200; `/login` 401 without the gate password; an unsigned `POST /api/webhooks/stripe` 400; the log shows migrations applied, the owner invite created, the web server ready and the worker finishing its seven scheduled jobs.
- **Not checked:** nothing behind the gate was opened (the gate password is Rod's to read), so sign-in, MFA enrolment, uploads to the disk and every screen are unexercised on staging. No restore rehearsed. The Stripe secret key, webhook signing secret and Hawkin token are not set yet.
- **Wording written for Settings > Phone** (to enter once signed in; the text stays off until the lawyer confirms):
  - Greeting: "Thanks for calling Teamwork Bloomington. We're coaching or helping another family right now. Please leave your name, number, and how we can help, and we'll get back to you soon. You'll also get a text from this number in a moment, so feel free to reply there instead."
  - Missed-call text: "Hi, this is Teamwork Bloomington. Sorry we missed your call! How can we help? Reply here and a coach will get back to you. Reply STOP to opt out."
  - If the text stays off, drop the greeting's last sentence, which promises it.

## Checkpoint 21 — Outside schedule, activity tracking, Primer lift, school breaks (2026-12-15)
Rod asked for a way for an athlete to share their practice, game, private training and school workout schedules, see them on one calendar with recommended training times, and answer a short check after each. He then steered it: the main purpose is tracking and showing that coaches watch each athlete's whole workload; the day before a game is encouraged and labelled "Primer lift"; rest and travel days exist only when a person marks them; school breaks belong on the calendar.

- **Built** (`docs/modules/anywhere.md`; decisions in DECISIONS.md, two entries dated 2026-12-15):
  - Linked calendars: paste an `https://` or `webcal://` address, preview, confirm; up to 6 per athlete; refreshed about daily by the existing worker; the address is stored encrypted and shown only as host plus last four characters.
  - One calendar for athlete, guardians and coaches (month grid, list by day on a phone), with Teamwork bookings, outside events, marked rest and travel days and school days off.
  - Recommended training times from the schedule only (`training_slot_recommendation_v1`), with owner-editable rules. Never books, charges or messages.
  - After-activity check for each outside event, open 48 hours; the reminder is off by default.
  - All activity record per athlete, coach workload board, coach review with an optional note (only a staff action marks a check reviewed), guardian weekly view.
  - School calendars: shared schools kept by staff, days off typed or confirmed from a feed, "My school isn't listed" as typed ranges, a planning list of upcoming breaks.
- **Added at merge review:** one person may have at most 12 pasted addresses fetched for a preview in an hour. Before this, discarding a preview freed its slot, so the 6-link cap did not bound how often the server could be made to open a typed address.
- **Also fixed at merge review:** when no session fits a day, the page named the part of the day that keeps the gap even when it was absurd ("before 3:45 AM" on a day with a 6:45 AM school workout). The window is now kept only when it falls inside the times of day sessions run in the next 14 days, taken from the sessions themselves; otherwise the page says the day leaves no room. Known leftover: such a day can still carry the "Best fit that week" label, because ranking does not yet look at whether any time is left.
- **Checks on the merged branch:** typecheck and lint clean; schema drift check reports no changes; vitest 108 files, 1845 passed on the merge, and the six calendar test files 282 of 282 after the two review fixes (the whole suite was not rerun after them); Playwright 700 passed, 2 skipped, 0 failed on the merge build; the calendar and Anywhere browser specs 24 of 24 on the final build. The build session also ran the calendar browser spec on each weekday and at 8:30 PM with the clock shifted (`scripts/e2e-at.sh`); that was not repeated at merge.
- **Not verified:** no real calendar provider's or school's address has been fetched (tests use an injected fetcher, the demo uses a generator; this container cannot reach arbitrary hosts). Nothing is deployed to staging yet. The workload board has not been load tested. `RECURRENCE-ID` exceptions are skipped, only weekly repeats are read, and a feed is cut at 200 events.
- **Staging:** `render.yaml` now asks Render to generate `CALENDAR_TOKEN_KEY`. The Blueprint plan shows that one change (add the variable to the web service). It has not been applied and no deploy has been triggered; both wait for Rod's go-ahead.
- **Watches and trackers:** researched, nothing built. Plan and limits in DECISIONS.md, "Watches and trackers". Apple Watch needs an iPhone app and Rod's Apple Developer organization account.
- **Open questions for Rod:** ten, in DECISIONS.md, "Open decisions for Rod (calendar links and tracking, 2026-12-15)".

## Checkpoint 22 — Watch and tracker workouts: the Hub's receiving end and the iPhone app (2026-12-16)
Rod said Apple Watch is by far the main device and that he has an Apple Developer account. Apple Health has no server to ask, so the route is a small iPhone app that reads workouts on the phone and sends them to the Hub. This checkpoint is the Hub half, plus the start of the app.

- **Built and merged** (`docs/DEVICE-API.md` is the contract the phone follows; decisions in DECISIONS.md, "Watches and trackers: the receiving end"):
  - Connect page `/anywhere/devices`: sample consent wording, then a one-time pairing code (8 characters, 10 minutes, single use, at most 6 an hour per athlete) shown as text, as a `teamworkhub://pair` link and as a QR code.
  - Phone API `POST /api/devices/pair`, `GET /api/devices/me`, `POST /api/devices/workouts`, `POST /api/devices/unpair`. The phone holds its own token (32 random bytes; only a SHA-256 hash is stored). These four routes sit outside the staging password because a phone app cannot answer it; each checks the token itself.
  - Workouts land on the athlete's activity record. A watch workout is attached to a calendar item automatically only when exactly one timed item overlaps it by at least half of the shorter of the two and at least five minutes (`device_workout_match_v1`); otherwise the family is asked. A person's choice is never overridden. Nothing is counted twice.
  - Heart rate and calories follow the health permission; type, time, minutes and distance follow the training permission.
  - Owner switch "Families may connect watches and trackers", off by default. The demo seed turns it on.
- **Fixed at merge:** one test file failed about one run in two ("Conversation not found" while seeding). The guardian list had no stated order and the seed picked conversations by position. Guardians are now listed by name, and the seed finds each conversation by who is in it.
- **Checks on the merged branch:** typecheck and lint clean; schema drift check reports no changes; vitest 111 files, 1914 passed, rerun after the guardian-order fix; Playwright 720 passed, 2 skipped, 0 failed (on the merge build, before the guardian-order fix, which changes one query's order and the seed). The build session also ran the device browser spec with the clock shifted to Thursday 10:00, Saturday 14:00, Sunday 07:15 and Monday 8:30 PM, 36 passed each; that was not repeated at merge.
- **Not verified:** no phone has called the API; every test drives it with requests written by hand. Rate limits are held in memory, so they reset on a restart and are per process. Nothing here is on staging.
- **iPhone app ("Teamwork Sync"), written and merged, never built or run on an iPhone:** folder `teamwork-hub-ios/` at the top of the repository; its `README.md` has the owner's first-build steps, the privacy notes and the full unverified list. Expo SDK 58 (React Native), so the iPhone build runs on Expo's servers and installs through TestFlight. It reads workouts from Apple Health (read only: type, start, end, active time, average and peak heart rate, active calories, distance), keeps the Hub token in the Keychain, pairs by QR code, link or typed code, shows the Hub's address before connecting, refuses a Hub that is not `https`, and sends in the order the contract asks.
  - **Checks, run again at merge:** `npm run check` in that folder: typecheck and lint clean, 11 test files, 199 tests passed. From a clean copy of the folder alone, `npm ci` works and 198 pass; the one that fails reads the Hub's contract document from the sibling folder and only applies inside the repository.
  - **Checks the build session reported, not repeated at merge:** `expo-doctor` 20 of 20; the generated iPhone project (made on Linux, then deleted) had only the HealthKit and HealthKit background-delivery entitlements, the two Health texts and no other permission; the app's own client against a real local Hub, 69 checks passed, 0 failed.
  - **Not verified, and cannot be without a phone:** that Expo compiles and signs it; Apple's permission sheet; reading a real Health store; whether iOS wakes the app in the background in time to send (the least certain part); the Camera opening the pairing link; TestFlight processing; whether Apple accepts the privacy manifest.
  - **Owner's answers so far:** Apple Developer account is probably Individual (to be confirmed on Apple's Membership page); he has a Mac. The first build is his to start, because it needs his Apple sign-in, which never goes through chat.
  - **Still open for Rod:** whether `com.teamworkbloomington.hubsync` is the final bundle identifier (it cannot change once the app exists at Apple); real icon artwork (the current one is a placeholder); how families get the app later (TestFlight external testing or the App Store; either needs a privacy policy address and Apple's review).
- **Open questions for Rod:** ten, in DECISIONS.md, "Open decisions for Rod (watches and trackers, 2026-12-15)".

## Checkpoint 23 — Staging updated with the calendar and watch work (2026-12-24)
Rod approved the staging update. Staging now runs commit `0a3b86b` (Checkpoints 21 and 22).

- **Applied:** the one planned Blueprint change (generated `CALENDAR_TOKEN_KEY`). Applying it also deployed the new code, so no separate deploy was needed. The three new migrations ran.
- **Fixed first:** the first owner invite ran out on 2026-12-17 and the start script refused to print another once the organization existed. The same owner now gets a new link at the next start, only when the old one has expired and nobody in the organization has ever set a password (`reissueLapsedOwnerInvite`). On staging it printed a new link, valid until 2026-12-27 14:15 UTC, which also shows that no password had been set there before.
- **Fixed test:** one device-matching test put a practice at 4 PM yesterday, on top of the seeded Tuesday and Thursday 4:30 PM session, so it failed on Wednesdays and Fridays. The matcher was right to leave the workout unmatched. The practice is now at 1 PM; the file passes with the clock set to each day of the week.
- **Checks:** vitest 1916 passed and that 1 failed; after the fix its file passes 29 of 29 (the whole suite was not rerun, only that test changed). Typecheck, lint and production build clean. The browser suite was not rerun.
- **Checked on staging:** health 200; the sign-in and watch pages ask for the gate password; the phone API answers without it (401 `unauthorized` with no token, 400 `invalid_code` for a wrong code).
- **Rehearsed locally on an empty database in staging mode:** owner invite, watch switch on, register an adult athlete, invite that athlete, pairing code, pair, one workout accepted. The phone's part was played by hand-written requests; no iPhone has done it.

## Checkpoint 24 — Tight days and watch wording (2026-12-25)
On staging since 2026-12-26 04:06 UTC (commit `f3fdb0d`, approved by Rod); no migration and no new setting.

- **Recommended times:** a day whose outside events leave no open time could still be picked first and labelled "Best fit that week". Such a day now ranks below every other day, primer days included, and is labelled "Tight day" if it is still picked. The new test fails without the change.
- **Watch wording:** the family page, the owner setting, go-live readiness and the docs said the iPhone app does not exist. They now say it is not in the App Store yet and that a code works with the test version.
- **Checks:** vitest 1918 passed; typecheck, lint and build clean; watch browser tests 6 of 6.
- **Slow scoreboard pages found by the full browser run (719 passed, 2 skipped, 1 failed):** Monthly funnel and Marketing economics took about 4 s to open or save, even with sample data. PostgreSQL was compiling the monthly query (JIT), not running it. The app's own connections now turn JIT off: about 0.35 s. The failing test, which allows 5 s for a save, failed 9 of 30 repeats before and 0 of 30 after.
- **Final checks after the JIT change:** browser suite 720 passed, 2 skipped, 0 failed. vitest 1917 passed and 1 failed: a go-live test still expected the old "app does not exist yet" sentence. The test now expects the new sentence and its file passes 26 of 26 (the whole suite was not rerun for that one-line test change).

## Checkpoint 25 — Front desk, speed and movement screen (2026-12-31)
Two migrations: `0043_session_moved_from` (one column) and `0044_movement_screens` (one table). No new setting.

- **Front desk:** the class page opens on the roster with badges for past-due bills, missing forms, holds, first visits, milestones and birthdays; check in everyone still booked; add a walk-in and check them in with one button. A past-due badge opens that family's bills.
- **Phone check-in:** the kiosk shows a code that is good for 15 minutes; a family scans it, signs in and taps a name. Signing in now returns people to the page they asked for.
- **Find people by typing** in the top bar and in every staff form that used to list the whole roster. Long lists come in pages with totals over all matches.
- **Memberships:** hold, change plan, In Season and cancel are one click from the profile, one form at a time. Upcoming bookings and past visits are listed separately (future bookings used to show as recent visits).
- **Schedule:** one class, or this and following, can move to another weekday without the schedule recreating the old one.
- **Settings:** owners set the deadlines for member requests. Staff with health access can type a body weight.
- **Movement screen** on the athlete progress page, health access only.
- **Speed at five years of synthetic history** (157 pages per role, local machine): owner median 17 ms, slowest 640 ms (`/scoreboard`); coach median 12 ms, slowest 296 ms; parent median 10 ms, slowest 136 ms. The slowest page took 3,463 ms before this work.
- **Checks:** vitest 1959 passed. Full browser suite before the last commits: 728 passed, 4 failed, 2 skipped. The 4 were 2 tests on both screen sizes that expected everything on page 1 of a list that now has pages; both tests are fixed. After the last commits only the affected specs were rerun, not the whole suite: journey, family credit, payroll (new), front desk, event offers and waitlist, plus the accessibility checks for the changed pages. All pass on desktop and phone.
- **Not verified:** a real phone camera scanning the kiosk code.

## Checkpoint 26 — Closures, groups, bulk changes, merging (2026-12-31)
One migration: `0045_facility_closures` (one table, two columns). No new setting.

- **Close the gym** (`/schedule/closures`): a day, several days, or from a time, for every location or one. Preview first, then one button. Reopen brings the classes back empty.
- **Groups & coaches** (`/people/groups`, and on each profile). Before this, no screen could create a group or assign a coach, and a coach sees only assigned athletes.
- **Change many people at once** from the People list, filter by coach or "no coach yet", and download the list.
- **Merge duplicates** (`/people/merge`, owner and admin).
- **Undo a check-in** on the class page; the credit is held again.
- **Bugs found by the new tests and fixed before release:** the closing preview showed 0 bookings for every class; a class under two closures stayed cancelled after both were reopened.
- **Checks:** vitest 1984 passed in 121 files. Full browser suite at the closures commit: 738 passed, 2 failed, 2 skipped. The 2 were the payroll test on both screen sizes: it could not run twice on one database because an approved payroll run cannot be deleted. The test is fixed. After the later work only these were rerun, on desktop and phone: groups, front desk, payroll, and the accessibility checks for people, schedule and Today. All pass.

### After checkpoint 26: skill checklist
Migration `0046_skill_checklist` (one column, one unique index). The feature list called skills verified, but no screen could create or record one. Settings > Skills keeps the list; sign-offs are on the athlete's profile.

### After checkpoint 26: class reminder and camp messages
Four new automation triggers, no migration: class reminder, camp sign-up received, camp payment due, waitlist spot offered. All rules start off. Sample wording is in the demo seed only; a real gym writes its own under Messages > Automations. The hourly worker scan picks them up, and each message is re-checked just before it is sent.

Messages > Automations now has one button that adds a ready-made message for each trigger with no rule, all switched off. A rule can no longer be switched on while its wording is marked sample. Fixed: templates refused `{{restart_date}}` and `{{pause_kind}}`, so the membership restart message could not name the date.

Empty gym check: started the app on a database with nothing but the owner, set the password through the invite link and opened 184 pages as the owner. No errors. It showed two empty starting points, now filled by one button each: automation messages and a standard exercise library (78 exercises). Browser suite on fresh data before these two buttons: 380 desktop and 377 mobile passed, 3 skipped (desktop only), 0 failed.

After the two buttons: 1,995 unit tests in 124 files passed; the changed pages passed in the browser on desktop and mobile. The full browser suite was not rerun after them.

Class limits per month (migration 0047): a plan can allow a number of classes per calendar month, enforced the same way as the weekly limit (booking, waitlist, staff override with a reason). Fixed in the Zen Planner membership import: members on a monthly limit, or on a class card with no remaining count in the file, were imported as unlimited.

Families see how many classes they have used this week or month on My Reservations. The paying parent can release a camp spot that has not been paid for; a paid, part-paid or in-progress payment still goes through the front desk.

Reports, the savings suggestion, the monthly recap and the membership check now read a plan's own weekly or monthly limit instead of guessing from its name. The kiosk offers the ready check for a second class when the first one was skipped. The membership audit page has browser tests.

Checks (2026-12-31): 2,002 tests in 124 files. Full browser suite before the last small changes: 382 of 383 desktop and 379 of 383 phone passed, 3 skipped; the one failure at each size was the kiosk ready check, fixed since. The affected specs were then rerun at both sizes and passed; the whole suite was not rerun.

## Checkpoint 27 — New families ask for a time (2026-12-31)
One migration: `0048_lead_session_index` (one index). One new setting, off: Settings > Class schedule on your website.

- **Fixed:** "Request this time" on the public schedule lost the chosen time; the form never read it. Now every open public session has a request button, and the choice reaches the form, the lead and the follow-up task.
- **Fixed:** a time given to a new family did not count in the normal class counts, so the front desk or another family could take the same spot. The session page also showed nobody coming.
- **Fixed:** after converting, nothing said the athlete still needed a booking. The lead page now does, with a button.
- The public schedule no longer lists classes that started earlier today.
- The schedule can be shown on the gym's own website.
- Screens no longer show job names, database column names or commands to staff.
- New families given a time are now included in class reminders and in "cancelled" and "changed" notices (rules stay off until turned on). They have no login, so a cancelled or moved session also gives the person who owns the lead a task. The lead page has a confirmation message ready to check and send.
- **Fixed:** between 7 or 8 PM and midnight, bills due that day showed as past due (dashboard, invoice list, aging report), coach assignments could start or end a day early, and a receipt could show the next day's date. These read the database's UTC date; they now use the gym's date. `tests/gym-date.test.ts` pins the clock to 8 PM on New Year's Eve.

**Checks (2027-01-01):** typecheck and lint clean; 2,013 server tests in 126 files pass. Full browser suite: 387 passed on desktop, 384 passed and 3 skipped on purpose at phone size. That run was on the build before the reminders, confirmation message and date fixes; 23 spec files covering those screens were rerun on the final build and pass at both sizes (the full accessibility and CSP sweeps were not repeated).
