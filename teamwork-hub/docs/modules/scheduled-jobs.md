# Scheduled jobs

Module `scheduled`. Code in `src/lib/scheduled/jobs.ts`, handlers registered in
`src/lib/jobs-registry.ts`, schedule created by `scripts/worker.ts`, status page
`/settings/jobs`, tests in `tests/scheduled-jobs.test.ts`, browser test `e2e/jobs.spec.ts`.

## What used to wait for a page load

| Evaluation | Page(s) that run it | Scheduled job | Function (shared with the page) |
|---|---|---|---|
| Referral progress (started, earned, new family discount, refund withholding) | `/refer`, People → Referrals, invoice creation | `growth.referrals.nightly` | `syncReferrals` |
| Team challenge completions and challenge badges | Athlete Home, `/leaderboards` | `community.challenges.nightly` | `syncChallengeCompletions` |
| Auto-achieved goals, XP ledger, badges | Athlete Home, `/goals`, performance page | `engagement.refresh.nightly` | `evaluateGoals`, `syncXp`, `syncBadges` (what `refreshEngagement` does) |
| Camps and clinics: unpaid holds that ran out (spot released, unpaid invoice voided), waitlist offers that ran out, freed spots offered to the next in line | `/shop/camps`, `/shop/camps/<id>`, `/events`, `/events/<id>`, every registration and waitlist join | `events.holds.nightly` | `releaseExpiredHolds` (see `docs/modules/events.md`) |
| Monthly recap finalization | first view of a closed month | `recap.monthly` (already existed, daily) | `runMonthlyRecaps` |
| Member journey: checklists started from memberships, holds, cancellations and visit counts; detectable steps ticked | `/follow-ups`, the journey panel on a person page | `journey.sync.nightly` | `syncJourneys` (see `docs/modules/journey.md`) |
| Linked calendars: read each athlete's linked calendar address and bring its events up to date; then read each school calendar feed and queue new entries for staff (it publishes nothing by itself) | "Refresh now" on a linked calendar (one link) | `anywhere.calendar.refresh.nightly` | `runCalendarRefresh` (see `docs/modules/anywhere.md` section 7) |
| After-activity check reminder | nothing (there is no page that sends it) | `anywhere.aftercheck.remind`, **hourly, and only for organizations that turned the reminder on** | `runAfterCheckReminders` (section 10 of the same doc) |

Two things set these apart from the other jobs:

- **Linked calendars makes outbound requests.** It is one of two jobs that fetch an address a person typed (the other is News watch). It goes through the guarded fetcher only (https, public addresses, the checked address is the one connected to, 3 redirects, 10 seconds, 256 KB). A link is read no sooner than 20 hours after its last read; a failed link waits 6 hours, doubling up to 7 days; a run makes at most 120 requests and leaves the rest for the next run. Each link is its own transaction, so one failure does not stop the others. The status page summary counts calendars read, not read, and left for the next run. It sends nothing. The same run then reads school calendar feeds (`runSchoolFeedRefresh`, at most 30 requests, each feed no sooner than 20 hours after its last read) through the same fetcher. For a school feed it only moves the dates of entries staff already confirmed and queues new entries for staff to review; it never publishes a day off. The summary adds school feeds read, not read, and entries waiting for review.
- **The reminder is the one job that writes messages**, and it is off by default. It is created hourly with the key `<type>:<org>:<local date>:<hour>` only while the owner setting is on. It goes through the messaging outbox (`systemSend`, `createDeliveries`), so consent, quiet hours, STOP and the "not configured" state apply. At most one reminder per athlete per recipient per local day. Tests and seeds send nothing.

Checked and not scheduled, because nothing is stored:
- **Streaks**: computed from attendance each time they are shown.
- **Retention radar, win-back list, milestones**: computed live from memberships, attendance,
  billing and feedback on every view. There is no cached score to refresh. Staff tasks and outcomes
  are only ever created by a person.
- **Helpful offers / opportunities**: computed live.
- **Automation rules** already run from the queue hourly (`automation.evaluate`).

The pages still run the same functions, so nothing changes when no worker is running.

## How the schedule works

- Every worker pass (`pnpm jobs:work`, about every 2 seconds when idle) calls `enqueueScheduledJobs`.
- For each organization whose **facility-local** time is past 2:00 AM (`NIGHTLY_HOUR`), it inserts
  one job per nightly type with the dedupe key `<type>:<orgId>:<local date>`. The unique index on
  `jobs.dedupe_key` makes every later pass that day, and any second worker, a no-op.
- If the worker was down at 2:00 AM, the jobs are created on its first pass later that local day.
  A whole missed day is not back-filled; the next night's run covers everything, because every
  evaluation looks at current data and not at "what changed since yesterday".
- The recap job keeps its own daily key and has no hour gate.
- Nothing else is needed in deployment: no cron entry, no second scheduler. See `docs/DEPLOY.md`.

## Safety properties (each has a test)

| Property | How |
|---|---|
| Idempotent, safe to run twice | Unique keys (`xp_events` idempotency key, one badge per athlete and key, one completion per challenge and athlete, one reward per referral and side) and conditional updates |
| Safe alongside a page load doing the same work | The same functions; referral and reward rows are locked `FOR UPDATE`; inserts use `ON CONFLICT DO NOTHING`. Tests race the job against the page function |
| Per organization | One job row per organization; handlers take the org id from the job |
| One failure does not stop the rest | Referrals and athletes each run in their own transaction (`forEachIsolated`). Failures are counted and the first five are kept in the job result and logged (`scheduled_job_item_failed`). Other organizations have separate job rows |
| A broken run is visible and retried | If every item fails, the handler throws: the queue retries with backoff (3 attempts) and then marks the job dead, which the worker reports to Sentry and the status page shows as Failed |
| Sends nothing (one exception) | No nightly handler creates a message, a delivery or a `messaging.deliver` job (asserted in tests). The only exception is the after-activity check reminder, which is off by default and goes through the messaging outbox. The recap job only sets the in-app notice. If a job ever needs to notify someone it must go through the messaging outbox, which stays "not configured" without a provider |

## Status page (`/settings/jobs`, owner and admin)

One row per scheduled job: what it does, its schedule, when it last finished for this organization
(facility time), the outcome (Completed, Completed with problems, Failed) and a one-sentence summary
built from the job result, plus whether a run is waiting or retrying. Reads the `jobs` table; no new
table. **Run now** puts one job on the queue for this organization and runs it in the web process
through the same handler (audited as `scheduled_job.run_now`). It exists so the jobs can be used and
checked before a worker is deployed.

## Not done

- No worker has been deployed, so the schedule itself has only run in tests and by hand locally.
- No per-job enable/disable switch and no configurable hour (2:00 AM is a constant).
- Challenge completions for one organization are one transaction (not one per challenge).
- Old finished job rows are not pruned.
