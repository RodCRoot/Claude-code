# Next steps (resume here)

Current state: all modules merged on branch `claude/teamwork-hub` (draft PR #12). Everything in FEATURE_MATRIX.md marked "verified locally" passes. Stripe is checked in test mode by script (PROGRESS.md, Checkpoint 18); no other provider is sandbox-verified. A private staging copy runs on Render at https://teamwork-hub-staging-po8r.onrender.com (PROGRESS.md, Checkpoint 20; `docs/DEPLOY.md`); it does not yet have the calendar links and tracking work from Checkpoint 21 or the watch receiving end from Checkpoint 22.

## Resume commands
```bash
cd teamwork-hub && bash scripts/setup-dev.sh   # Postgres role + databases, .env, install, seed
pnpm test && pnpm typecheck && pnpm lint
pnpm build && PORT=3000 pnpm start &            # then: PW_CHROMIUM=<chromium path> npx playwright test --workers=1 --trace off
```

## Planning documents (read before any cutover work)
- `docs/REPLACEMENT-PLAN.md`: four separate replacement decisions and the cutover rules; nothing is cancelled until the gates there pass.
- `docs/HAWKIN-CONNECTORS.md`: which Hawkin data route to use (archived exports first, then read-only API backfill) and the read-only account inspection checklist.
- `docs/VALIDATION.md`: scenario-to-test map; the "Gaps" section lists what still has no automated coverage.

## Prioritized backlog
0. **Start at `/settings/go-live`** (owner login): it lists what blocks real families using the hub. Then run the real Zen Planner export through `/imports/zenplanner` on a private database only (never commit it). The full-history exports `zp-01-people.csv`, `zp-02-memberships.csv` and `zp-03-bills.csv` (2026-11-15) are in Rod's private Drive folder "Zen Planner export for Teamwork Hub (private)" > "1 - Data exports (CSV)"; ignore the two files dated 2026-11-14. Download them there; never copy them into the repo. Import order: people, memberships, bills. The Attendance grid is not exported yet. Dry-run totals are in `docs/modules/imports-exports.md`.
1. **Account research (blocked on access):** Zen Planner Studio, Hawkin Cloud, TeamBuildr read-only exploration → verify import mappings, save presets. See BLOCKERS.md and the inspection checklist in `docs/HAWKIN-CONNECTORS.md`.
2. **Sandbox verification (needs keys):** Stripe test mode (checkout, subscriptions anchor/first charge, refunds/disputes/payouts fields), PayPal sandbox (orders, subscriptions approval link, webhook verification), Venmo on a real phone. Mark `verified_sandbox` only after a real round trip.
3. **Google Calendar (needs console setup):** create OAuth client per `docs/modules/scheduling.md`, set env, connect one coach, verify push + free/busy.
4. **Email/SMS provider (needs keys):** enables family self-signing (email codes), automations, invites by email; then register the inbound/bounce/STOP webhooks (`docs/modules/crm-messaging.md` → Provider setup) and verify one round trip per provider.
   - **Phone line (needs the ported number in Twilio):** built and tested with signed fixtures only. Follow "Twilio setup" in `docs/modules/crm-messaging.md` → "Phone line (Twilio voice)", make the three test calls, and work through "Not verified" there. Get the missed-call text confirmed by a lawyer before turning it on (DECISIONS.md, 2026-12-09). Possible follow-ups: a recorded greeting in the owner's voice, business hours, deleting recordings from the hub.
5. **Staging (live, private):** deploys are manual (Render dashboard, Manual Deploy, or the Render tools). Still to do there, all needing Rod:
   - Stripe: paste the `sk_test_` key as `STRIPE_SECRET_KEY` in Render (service, Environment); create the dashboard webhook endpoint `<staging address>/api/webhooks/stripe` at API version `2026-11-18.endive` with the events listed on Billing > Providers; paste its signing secret as `STRIPE_WEBHOOK_SECRET`; then pay one test bill by hand on Stripe's hosted page and save a card.
   - Hawkin: paste `HAWKIN_REFRESH_TOKEN` in Render and run the read-only sync (`docs/HAWKIN-CONNECTORS.md`).
   - Phone: enter the greeting and missed-call text in Settings > Phone (wording in PROGRESS.md, Checkpoint 20); leave the text off until the lawyer confirms.
   - Not rehearsed: restoring the managed database or the uploads disk. Staging has no real member data; keep it that way until restores are rehearsed.
   - Calendar links: `render.yaml` now generates `CALENDAR_TOKEN_KEY` for staging, but the Blueprint change is not applied and the Checkpoint 21 code is not deployed (both wait for Rod). After that deploy, link one real calendar per provider families use (Google, Apple, TeamSnap, GameChanger and similar) and one local school feed if a school publishes one; no real provider's address has been fetched yet, only the injected test fetcher and the sample generator. School break dates have to be typed by staff in Settings > Schools (no official feeds were found for the local school systems).
5a. **Watches and trackers:** the Hub's receiving end is merged (PROGRESS.md, Checkpoint 22; contract in `docs/DEVICE-API.md`); it is off for families until the owner turns it on in Settings, and it is not on staging. The iPhone app is being written in `teamwork-hub-ios/` on branch `claude/teamwork-hub-wip-ios` (not merged). Waiting on Rod: whether his Apple Developer account is an Individual or an Organization (developer.apple.com/account, Membership details), and a free Expo account at expo.dev. Then: link Expo to Apple, make the first TestFlight build, install it on Rod's phone and prove one Apple Watch workout reaches the Hub. Fitbit and Garmin come after that.
6. **Open decisions:** see the "Open decisions for Rod" sections in DECISIONS.md (security review, 13 membership/payroll policy questions, 11 from the athlete experience wave, 10 on calendar links and tracking, 10 on watches and trackers). Answers are mostly Settings changes, not code.
7. **VBT follow-ups (unblocked):** the four surfaces are built (`docs/modules/training.md` → "Bar speed"). Left: verify the GymAware header mapping against a real export; decide whether the live %1RM should use the athlete's own load-velocity line instead of the published curves; a body-weight entry field for staff (today it comes from Hawkin trials or the Showcase seed); an FMS movement screen (7 tests, 0 to 3, total out of 21, flag under 14) needs its own small form and health-access gating because the KPI entry form takes 3 metrics per session and has no derived totals.
8. **Product depth (unblocked):** Playwright coverage for payroll, member requests and membership audit pages; Settings screen for member-request SLAs; verify the Zen Planner payroll paste format against a real export; kiosk QR; series weekday moves; offline beyond today's workout.
9. **Athlete experience follow-ups (unblocked):** link products to a session series so camps and clinics can be sold online; browser tests for the display-name and shoutout forms (server-side tests only today); push or email nudges for streaks once a provider is connected.

## Resume prompt
"Continue Teamwork Hub from `teamwork-hub/NEXT_STEPS.md`, `PROGRESS.md`, `FEATURE_MATRIX.md`, and `BLOCKERS.md` on branch `claude/teamwork-hub`. Run `pnpm install && pnpm db:fresh && pnpm test` first, then take the top unblocked item."
