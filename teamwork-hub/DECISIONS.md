# Decisions

## Five decisions that change the architecture or migration

These are the decisions whose answer changes what gets built or how the migration runs. Where the code already takes a default, that default is named so Rod can confirm or overturn it. Details and evidence are in `docs/REPLACEMENT-PLAN.md`.

1. **Which subscriptions are actually in use and intended for retirement.**
   Confirmed by Rod (2026-10-14): Zen Planner Studio; Hawkin Cloud with leased force plates; GoHighLevel on the "Automatic Members" agency plan; Google Workspace; TeamBuildr. PushPress is not in use. Tiers, renewal dates, the plate lease terms and the Automatic Members agreement are still unknown.
   Recommended default: Zen Planner and GoHighLevel are the retirement targets under decision 1, as two separate cutovers (GHL last, since it can stay as the SMS transport); TeamBuildr is gated on the essentials list; Google Workspace stays (email and calendar); Hawkin is never a retirement target (see decision 3), and the plate lease makes that firmer.
   Consequence: three cutovers to plan (Zen Planner, GHL, TeamBuildr) and one system to keep integrating with (Hawkin). GHL automations built inside GHL must be inventoried and rebuilt as Hub rules before GHL goes; the SMS number needs a porting decision.

2. **Stripe as the primary processor, with PayPal and Venmo for one-time payments only.**
   Decision: which provider owns recurring billing.
   Recommended default (what the code does): Stripe Billing or PayPal Subscriptions may hold a recurring membership, but the UI offers Venmo for one-time invoices only because recurring Venmo is not documented by PayPal (`docs/modules/billing.md`, "Venmo decision"). Stripe is the processor the cutover plan and the sandbox checklist are written around.
   Consequence: payers re-enter payment details on hosted checkout (or Rod requests a PAN migration through Stripe's Data Migrations team). Every recurring charge has exactly one owner, enforced by DB checks and the renewal job. Choosing PayPal Subscriptions as primary instead would be supported by the code but would need its own sandbox verification first.

3. **Hawkin stays the capture system; the Hub syncs read-only.**
   Decision: whether the Hub ever replaces force-plate acquisition.
   Recommended default (what the code does): no. The Hub holds a read-only API client and a CSV import; it never writes to Hawkin and never talks to a plate. Metrics imported from Hawkin keep `defined_by = hawkin`; Teamwork-derived values carry their own formula keys.
   Consequence: the Hawkin subscription cannot be cancelled by this project under any outcome. The dependencies that would have to be resolved first are listed in `docs/REPLACEMENT-PLAN.md`, decision 4. Historical import and ongoing sync are valuable on their own but do not change this.

4. **TeamBuildr retirement gate: which features must exist first.**
   Decision: what has to be true before the TeamBuildr subscription ends.
   Recommended default: the essentials list in `docs/REPLACEMENT-PLAN.md`, decision 2: program building and assignment, athlete logging on phones and weight-room tablets with offline tolerance (checked on real devices), maxes with percentage loading, coach review, a confirmed historical import of maxes and workout logs, and a comparison period signed off by the coaches. Historical import alone is not enough.
   Consequence: three of those items are not done (device check, confirmed import mappings, comparison period). Until they are, TeamBuildr stays. Nice-to-have items (calendar-wide drag, native app, full report catalogue, VBT UI) do not gate retirement.

5. **Family discount and the other policy confirmations.**
   Decision: the membership and payroll policy questions listed under "Open decisions for Rod (Teamwork membership policy, wave 4)" below. The family rate itself was decided on 2026-11-16 (see "Decisions Rod has made"); its cap was confirmed on 2026-11-17 and its timing decided on 2026-11-23; whether imported memberships count is still open.
   Recommended default (what the code does): every value is a Settings entry with a "Needs confirmation" badge until confirmed; the seeded plans are labelled samples; the family rate is applied by `syncFamilyDiscount` from the household head count.
   Consequence: no member can be cut over at a real price until these are answered, because the renewal job would invoice sample amounts. Answers are Settings changes, not code, so they do not block anything else.

## Implementation decisions

Reversible implementation choices made autonomously during the build. Newest last.

| # | Decision | Why | Reversal cost |
|---|---|---|---|
| D1 | New sibling app `teamwork-hub/` instead of extending `teamwork-scoreboard/` | Scoreboard is a KPI/accountability tool on SQLite; Hub needs a much larger relational model, Postgres concurrency guarantees, and family/athlete portals. Scoreboard untouched. | Low — patterns (Next 16, Drizzle, Tailwind) are shared. |
| D2 | Next.js 16 App Router + TypeScript + server actions; modular monolith | One deployable, server-side authorization everywhere, matches existing repo stack. | Medium |
| D3 | PostgreSQL 16 + Drizzle ORM; migrations in `drizzle/` | Required integrity: exclusion constraints (no coach/room double-booking), partial unique indexes (one live booking per athlete/session), row locks for credits, CHECK constraints, append-only triggers. | Medium |
| D4 | Opaque random session token in httpOnly cookie, SHA-256 hash stored in `auth_sessions` (revocable), bcrypt passwords, lockout after 5 failures, TOTP MFA (otplib) for staff | Revocation + MFA state per session; no JWT secret rotation complexity. | Low |
| D5 | Authorization in one module (`src/lib/authz/policy.ts`) with capability sets per role and per guardian link | Guardian permissions are per-relationship (health, training, booking, forms, messaging) and independent of payer permissions. | Low |
| D6 | Person ≠ user ≠ athlete ≠ guardianship ≠ household ≠ payer account | Required by brief; separated parents, unrelated same-surname families, adult self-payers. Nothing auto-merges. | High (core model) |
| D7 | Postgres-backed job queue/outbox (`jobs`, `FOR UPDATE SKIP LOCKED`) rather than Redis | One less service; transactional enqueue with business changes. | Low |
| D8 | Local-disk object store behind an S3-shaped interface; files served only by auth-checked route handlers | Works in this environment; bucket backend can be swapped. | Low |
| D9 | pnpm instead of npm | npm 10.9 arborist crashes (`edgesOut` null) resolving vitest 4 peers. | Low |
| D10 | All seed data synthetic, `is_demo=true`, `.test`/`example.test` emails, products named "Sample …" with placeholder prices | Brief forbids inventing real prices/policies or seeding real athletes. | Low |
| D11 | Interval arithmetic in exclusion constraints via an IMMUTABLE helper `tw_buffered_range()` | Postgres rejects STABLE timestamptz±interval in index expressions; minute offsets are timezone-independent so IMMUTABLE is correct. | Low |
| D12 | Separate worktree per parallel module agent; lead merges and renumbers Drizzle migrations | Parallel delivery without shared-file churn; migrations regenerated against merged schema (no drift) | Low |
| D13 | Job runners claim only job types they have handlers for | Specialised runners (and parallel tests) never steal and fail others' jobs | Low |
| D14 | Body-map review tasks carry no symptom details | Operations staff can see tasks but have no health access | Low |
| D15 | Signer identity step-up on by default for waivers/agreements; staff-witnessed in-person fallback when email isn't configured | Typed name alone is not adequate identity evidence | Low (org setting) |
| D16 | Google Calendar scope `calendar.app.created` + `calendar.freebusy` (Teamwork-owned calendar per coach) | Narrower than full calendar access | Low |
| D17 | Scheduled work rides the existing Postgres outbox: the worker creates one job per organization, job type and facility-local date (dedupe key) after 2:00 AM local; each athlete or referral runs in its own transaction; pages keep calling the same evaluators | No second scheduler to deploy; idempotent evaluators make reruns and concurrent page loads safe; one bad record cannot stop a night's run | Low |

## Open decisions for Rod (from the security review)
- Which proxy hop to trust for client IP (rate limit + signature evidence) — set at deployment.
- Coaches currently see facility-wide attendance/no-show reports (not health data). Restrict to assigned athletes?
- Guardians see co-guardians' email/phone on their child's page (separated parents). Hide?
- Login resolves by email across orgs; fine single-tenant, revisit if multi-tenant.
- Exporting an approved payroll run marks it "exported" on download (GET, audited, idempotent; approved runs are immutable). Move to an explicit "Mark exported" button?

## Open decisions for Rod (Teamwork membership policy, wave 4)
Defaults come from Rod's documented procedures; every value is editable in Settings → Membership policy, and unconfirmed ones show "Needs confirmation".
1. ~~Family discount: 10% or 15%?~~ **Decided 2026-11-16:** 5% per active household member (2 → 10%, 3 → 15%, 4 → 20%); see "Decisions Rod has made". Still open here: reference plan prices differ between sources; the seeded "Sample —" plans are labelled to confirm.
2. Does the partial first month (stub) count toward a 6- or 12-month commitment? Currently no: the term starts on the 1st after the stub.
3. Should a hold extend the commitment end date? Currently no.
4. In Season "commitment carries over": read as In Season months counting toward the commitment, end date unchanged.
5. Are In Season terms capped for members not on a 12-month plan? Currently uncapped.
6. "2 months" of hold / In Season is counted as 62 days. Calendar months instead?
7. Unused sessions when a paid month goes on hold: weekly limit × days left ÷ 7, minus attended/no-show sessions; unlimited plans need staff to enter the number.
8. Do past-due memberships count as "active" for punch-card use? Currently no.
9. Generic decline / "do not honor" treated as retryable; family card-update wording is sample text.
10. A plan version's own cancellation notice overrides the 30-day policy. Intended?
11. College weekly plan bills every 7 days from start. Align to Mondays instead?
12. Membership audit: In Season plans are recognised by name ("In Season"); siblings are grouped by payer account; Zen Planner-era amounts are estimates (no ZP billing history imported).
13. Payroll: flag thresholds (over 12 h, 2.5× usual shift, under 0.5 h, 90 min off usual start) and the flat 17% deduction are placeholders; confirm with the accountant.

## Open decisions for Rod (athlete experience wave)
Each one is a setting or a small change, not a rebuild. The current behaviour is listed first.
1. Any edit to a recruiting showcase pauses its public link until it is published again. Keep links live through small edits?
2. Left/right asymmetry numbers are kept off showcases and monthly recaps. Show them?
3. The showcase consent wording and the referral page wording are labelled sample text. Supply the real wording.
4. Referral program: does "signs up" mean the first settled payment (current) or a number of days active? And when the new family's first invoice is smaller than their discount, the rest is not carried over to a later invoice (current). Carry it over instead?
5. Camps and clinics are not sellable online yet: a product is not linked to a specific session series.
6. XP is never taken back after an attendance correction or a removed shoutout (the ledger is append-only).
7. Leaderboards: an athlete with no birthday on file is not ranked; staff see the same public rows as families; families only see the age bands their own athletes are in.
8. Gym TV links never expire; they work until revoked. Add an expiry?
9. Operations staff can read session feedback; coaches never see billing signals on the retention board. Confirm both.

## Decisions Rod has made
- **Referral reward (2026-11-11):** $50 when the referred family signs up. Implemented as a $50 account credit to the referring family, earned when the new family's first payment settles, and issued only after a staff member approves it. The demo seed uses this value. In a real org it is set in Settings → Growth (the program stays off until an owner turns it on). Still open: whether "signs up" should mean the first settled payment (current) or a number of days active.
- **Referral reward for the new family (2026-11-11):** the referred family also gets $50 off. Implemented as a configurable amount in Settings → Growth ("Discount for the new family"; empty, meaning off, in a real org; $50 in the demo seed, replacing the sample session credit).
  - *When it applies:* it is reserved when the referred lead is converted to an athlete on a new billing account, and it comes off that account's **first open invoice above $0** as an invoice discount. This happens the moment the invoice is created (billing calls the referral evaluator), and also on page load and in the nightly job.
  - *No staff approval, on purpose:* a discount only lowers an invoice the family still has to pay. Nothing is paid out, nothing is recorded as a payment, and a refund returns only what the family actually paid, so the discount reverses itself. Staff can still decline a reserved discount before it applies (People → Referrals).
  - *The one case that does need approval:* if the first invoice was already paid before the discount could apply (for example the amount was configured afterwards, or the first invoice is billed by a provider subscription), it becomes a pending **account credit** and waits for the same staff approval as the referring family's credit, because credit is money-like.
  - *Abuse guards:* one per new payer account and one per referral (database unique indexes), so a second child or a second referral never stacks; never for existing or returning families (nobody on the account had a membership, and the account had no invoice, before the inquiry; enforced even if "the referred family must be new" is switched off); never for self-referrals or leads put on the referrer's own account (rejected at attribution and again at conversion); not applied while a payment is in flight; not on invoices billed by a provider subscription or Zen Planner; capped at the invoice balance with no carry-over; a voided unpaid invoice gives the discount back for the next invoice.
  - *Refunds, both sides the same:* a first payment refunded in full does not earn; if it is refunded after earning, every reward still pending (the referrer's credit and any converted new-family credit) is withheld automatically with the reason "First payment was refunded", and approval is refused in the meantime. Credit a staff member already approved is not taken back automatically; the Referrals page flags it for review.
- **Parents can log at-home sessions for athletes under 13 (2026-11):** a guardian may finish an On Your Own session and enter its effort rating for a child.
  - *Which guardians:* the guardian link must have **both training access and booking access** (new capability `training.log_at_home` in `policy.ts`). Training access because they already see the library and logged effort; booking access because that is the existing flag for acting on the child's activity. A co-parent who cannot book (Casey) or cannot see training cannot log. Health access is not required: effort ratings are training data, as on the load page.
  - *Which athletes:* under 13 by the birthday on file. **An athlete with no birthday on file does not count as under 13 here.** Elsewhere an unknown age takes the more restrictive reading (the library is limited to under-13 sessions); here the restrictive reading is that nobody else may log in the athlete's name. Staff enter the birthday to enable it. It stops on the 13th birthday.
  - *Scope:* at-home sessions only. Workouts, habits and practice or game logs stay with the athlete and coaches.
  - *Record:* the completion stores who logged it and `logged_as = guardian`; the audit entry says a parent logged it on behalf of an athlete under 13; coaches see a "Logged by parent: name" badge in the review queue and families see "logged by a parent" in the history. It counts toward streaks, XP and load exactly like the athlete's own log (same rows).
- **One gym TV board for the whole business is fine (no per-location boards).** Nothing to build; the board stays one per organization.
- **News clips need approval (2026-11-12):** "have me approve them before sharing". No auto-sharing exists; owner/admin approve every clip, with a setting to extend approval to operations or coaches.
- **Local news sources (2026-11-12):** watch the Herald-Times, the Bedford paper and Greene County sports coverage, plus alumni college athletes.
- **Pre and post session check-ins (2026-11-12):** short questionnaires tracked over time: liked, did not like, anything that hurt, notes, intensity and soreness, not only a 1 to 5 rating.
- **Parent screens (2026-11-11, revised 2026-11-13):** Rod first asked for a close match to Zen Planner, then said "the parent side doesn't have to match zenplanner". The current layout (built in Zen Planner's general shape) stays; no further parity work or parent screenshots are needed. `docs/modules/zp-parity.md` is kept as a record only.

- **Family rate (2026-11-16, relayed through Rod's Zen Planner session).** Replaces the flat 10% per payer account. Built the same day; details in `docs/modules/billing.md`, "Family rate (household tier)".
  - *Household, not payer.* Eligibility is counted over the household (the hub's `household_members` graph, which imports build from the Zen Planner Family ID). Two brothers get the rate even when separated parents pay on different accounts. An athlete in no household counts as a household of one.
  - *Tiered by active head count.* Rate = 5% × the number of active members in the household, nothing below 2: 2 → 10% each, 3 → 15% each, 4 → 20% each. Every active member gets the same rate.
  - *Active* means a current membership. A member on hold neither counts toward the tier nor receives the discount while held; cancelled and expired do not count.
  - *Recalculated* for the whole household on every membership event, every active member repriced.
  - Choices made while building it, each changeable: **not-started (pending) memberships count** (the owner's exports counted current and not-started as active); **past due counts** (the family is still enrolled; a late bill should not raise the siblings' price); **an athlete in two households** (separated co-parents) gets the larger household's rate and the two households are not merged; **a membership that already carries another discount is left alone** (no stacking) but its athlete still counts; a parent with an athlete record and an active membership counts like any other household member.

- **Sales tax for Indiana, and size variants for inventory (2026-11-23).** Rod, in his words: "yes build sales tax for indiana use, and size variants for inventory". Built as: one sales tax rate for the organization (default 7.00%, "Indiana state sales tax", editable by owner or admin, audited); a "Taxable" switch per retail product that is OFF for every product until staff turn it on, and that cannot be turned on for memberships, training, camps or packs; tax on taxable lines after any price discount, rounded once per bill, half up; the rate and tax are stored on the bill when it is issued and never change afterwards; credits do not reduce tax; Zen Planner history is not taxed. Retail products can have sizes (or another single option) with stock counted per size; a size must be chosen at the front desk and in the Family Shop, and it prints on the bill and receipt. Retail goods can now be listed in the Family Shop (pick up at the front desk). Details: `docs/modules/billing.md`, "Sales tax" and "Retail variants". Open questions are under "Open decisions for Rod (sales tax and retail, 2026-11-23)".

**Rod on 2026-11-30: "no need. In indiana services arent taxed. We only need the retail feature for supplements and apparel".** The sales tax report stays as built (counted by the month a bill was issued); no cash-basis version is wanted. Sales tax scope is retail supplements and apparel only; services are never taxed.

**Decided by Rod on 2026-11-23, in his words: "only physical products. Muscle milk is exempt because it's food (ready to drink)".** Physical retail goods are taxed; food and drink are exempt; services are never taxed. In the hub: a retail product created on Billing → Products starts taxable unless staff tick "food or drink exempt from sales tax"; the switch can be changed later on the product and only affects new bills. Products created any other way (imports, seeds) start untaxed. This is the owner's rule as stated, not tax advice from the hub.
- **Family rate timing: immediately, with a sibling credit (2026-11-23).** Rod, in his words: "immediately. You can prorate the sibling for a bill credit for the remainder of the billing period w/ discount so it can be applied to next months bill. Just throw that in as an 'added perk' for the upsell process". Built the same day; details in `docs/modules/billing.md`, "Timing".
  - *Rate goes up mid-period:* each member already enrolled, on a hub-billed membership that carries the family rate and whose current period is already billed, gets a bill credit = (new percent − old percent) × the amount billed for that period before discounts × (days remaining ÷ days in the period), rounded once to the cent. Days remaining runs from the day the rate changed through the last day of the billed period, both included. Example: $129.00 billed for 1 to 30 November, a sibling enrols on the 16th (0% to 10%): 15 of 30 days, credit $6.45, December bill $129.00 − $12.90 − $6.45 = $109.65.
  - *How it is paid out:* never in cash and never by changing the bill already issued. It is an account credit entry tied to the membership and comes off that membership's next bill automatically, as its own "Family rate credit" row. A credit larger than the next bill takes that bill to $0 and the rest carries to the bill after.
  - *Who gets none:* the newcomer (first bill already at the new rate); a membership on another discount; imported Zen Planner memberships; Stripe/PayPal subscription memberships (staff task instead, the hub cannot credit a provider's bill).
  - *Rate goes down (the hub's reading, to confirm):* Rod described a credit for the gain only. So when a member cancels, goes on hold or expires, nothing is charged or clawed back for the period already billed, a credit already earned is kept, and the lower rate starts with the next bill.
  - *Setting:* Settings → Membership policy, "Family rate: credit existing members when the rate goes up mid-period", on by default.
  - *The added perk:* the sibling offer, the staff first-bill preview and the guided sign-up plan step say "Enrolling a sibling now also earns each member already enrolled a credit on next month's bill, for the higher family discount over the rest of this billing period." with the estimated amounts where a preview shows amounts. Sample wording. Nothing is sent.
  - *Choices made while building it, each changeable:* the base is the billed amount before discounts (the family rate is a percent of that); "the day the rate changed" is the day the new membership was created, also when it starts later; a credit is not taken back if the new membership is withdrawn before it starts; a rate that drops and returns inside one period is not credited twice.

## Open decisions for Rod (sales tax and retail, 2026-11-23)

The hub is software, not tax advice. These were assumed so the feature could be built; each is changeable.

1. **Which products are taxable is for Rod's accountant.** Every product starts untaxed, including the sample T-shirt and protein drink. Nothing is taxed until someone ticks "Taxable" on a retail product under Billing, Products.
2. **The rate.** 7.00% is the starting value and shows "Needs confirmation" in Settings, Payments until an owner or admin saves it. Rod to confirm it with his accountant.
3. **Selling at zero stock is not allowed** for items that track inventory (the rule the point of sale already had), at the front desk and in the shop. Should staff be able to sell a counted item at zero (for example when a delivery has arrived but not been entered)?
4. **Accrual basis for the Sales tax collected report.** Tax counts in the month the bill was issued, paid or not, to match the existing Invoiced report; a column shows how much of it sits on unpaid bills. If the accountant files on a cash basis, the report needs a cash view.
5. **Discounts and credits.** A price discount on a bill lowers the taxable amount of the lines it is spread over; a credit (family rate credit, referral reward applied to an open bill) lowers what is due but not the tax. The referral "new family discount" is applied after a bill is issued, so it is treated like a credit and leaves the tax as issued. Accountant to confirm this treatment.
6. **Retail in the Family Shop is pick up only**, and the stock is taken off the count when the order is placed, before it is paid. An unpaid order holds that stock until staff void the bill (voiding puts it back). Is that right, or should stock be held only once paid?
7. **Uncollectible bills** stay in the Sales tax collected report (accrual), shown in the "on bills not paid" column. Accountant to say whether written-off tax should be deducted.
8. **Money reports include tax.** Collected revenue and the scoreboard money figures are money received, so they include any sales tax collected. Should the scoreboard show revenue net of tax?
9. **One option per product.** A shirt can have sizes, or colors, not both. Say so if size and color together are needed.
10. **A product whose sizes are all deactivated** is sold as a plain item again from its unassigned stock.

## Open decisions for Rod (owner tools wave)
1. Check-ins: likes, dislikes and rating reach the coach with the athlete's name only if the athlete ticks "show my coach" (the old form's promise). Make named the default?
2. Check-ins: should a coach be able to fill one in on behalf of a young athlete? **Built (2026-11-14):** a coach with access to the athlete can, at any age, labelled "entered by coach"; see `docs/modules/checkins.md`, "Coach entry". Still open: limit it to younger athletes?
3. News watch: the Bedford Times-Mail is effectively not covered by free feeds. Paid news service, or add Bedford clips by hand?
4. News watch: the news search feed is a third-party service; review its terms before real use.
5. Wins: consent wording, caption templates and XP values are sample values.
6. Existing saved cards in Zen Planner: ask Zen Planner's processor for a transfer to Stripe, or have families re-enter once at cutover?
7. Bank pay: offer a monthly discount for paying by bank account? (Card surcharges are not built; ask the accountant.)
8. Membership agreement and waiver wording: everything in the app is sample text until the real documents are supplied.

## Open decisions for Rod (agreement rules audit, 2026-11-16)

Found by reading the code and proven by tests (`tests/billing-agreement-rules.test.ts`). Items 1 and 3 were answered the same day by the owner's family rate rule (household, not payer; a member on hold does not count) and are built; what remains of the family rate is item 2 (timing, item 4, was decided on 2026-11-23).
1. ~~Family discount: who counts as siblings?~~ **Decided 2026-11-16:** the household, not the payer account. See "Decisions Rod has made".
0. **Family rate applies to new memberships going forward (Rod, 2026-11-17, in his own words: "Don't switch anything. Just new memberships going forward.").** The "count one-off Zen Planner purchases" setting stays off. Nobody's existing Zen Planner membership is repriced or corrected because of this rule: the hub never reprices or bills imported memberships, and the households the audit found without the rate are not adjusted retroactively. The rule prices memberships created in the hub from now on.
0. **Family rate, confirmed by Rod on 2026-11-17 (relayed through his Zen Planner session):** the 25% cap stays, as a guard against a data error (a household past it gets the cap and staff get a task); no stacking (a member on another discount keeps it, does not also take the family rate, and still counts toward the household); whole households move to hub billing on one date. A one-off Zen Planner purchase (Installment Plan "Single Payment": drop-ins, single classes) does not count toward a household's head count; this last point is a setting ("Family rate: count one-off Zen Planner purchases"), off by default and awaiting Rod. It matters: in the real export, counting them gives 28 qualifying households (25 pairs, 1 trio, 2 of four); not counting them gives 19, all pairs, so nobody is above 10% today. Timing was decided on 2026-11-23 (see "Decisions Rod has made"). Still open: an athlete in two households taking the larger household's rate.
2. **Family rate during the move from Zen Planner (default chosen 2026-11-17, awaiting Rod).** A household member whose membership is still billed by Zen Planner and is current now **counts** toward the head count (setting "Family rate: count household members still billed in Zen Planner", on by default, flagged as needing confirmation). The imported membership itself is never re-priced or billed by the hub. Reason: in the real export, 15 of 28 qualifying households have members renewing in different months (median gap 62 days), so moving members in renewal order would leave the first child moved paying full price for months. The risk the other way: the hub cannot see whether Zen Planner is really charging that membership this month, and items imported without a Membership Label (class tuition, drop-ins) that are still current also count. Moving a whole household on one date avoids the split altogether. Rod to confirm, or turn the setting off.
3. ~~Family discount and holds.~~ **Decided 2026-11-16:** a member on hold neither counts nor receives the rate while held.
4. ~~Family rate timing.~~ **Decided 2026-11-23:** immediately, with a bill credit for the existing sibling for the rest of the billing period, applied to the next bill. See "Decisions Rod has made". One reading to confirm there: nothing is charged back when the rate goes down.
4a. **Family rate cap (open).** No ceiling was stated, so the hub caps the rate at 25% (5 members) and raises a staff task for any household that would go past it instead of capping silently. Is 25% right, should it be higher, or is there no ceiling? It is one number in Settings → Membership policy, flagged "Needs confirmation".
5. **Zen Planner fixed terms set to renew into another fixed term.** The member agreement rolls a 6-month (or other fixed) term to month-to-month at the committed rate, and the hub does exactly that for memberships it bills. Zen Planner has current six-month memberships set to renew into a new six-month term (32 by the owner's count). The hub flags and lists them (Imports → Zen Planner → Discount review → "Set to renew into another fixed term") but cannot change Zen Planner: someone has to change the Renewal Type there, member by member, before each term ends.
6. **A bill that disappears from a later Zen Planner Bill export** (deleted or voided there) stays in the hub's imported history. Should a full re-export be able to mark missing bills as removed?

## Zen Planner import, catalog and discounts (2026-11-13)

Built from `docs/ZENPLANNER-MAP.md`. Defaults in use, each changeable without code:
- **Prospect Status → lead stage:** New Prospect → New; Call 1 and Call 2 → Contacted; Ready to Sign → Assessment Done; Not Interested → Lost. The hub's own stages were kept rather than replaced with Zen Planner's five. Say so if the pipeline should use Zen Planner's stages instead.
- **Health columns** (Special Needs, Medications, Allergies) are visible to owner, admin, the assigned coach and guardians with health access; operations sees only that something is on file.
- **Imported guardians** get no health access and are not emergency contacts until staff change it per family.
- **Plan catalog:** 20 draft plans at the Zen Planner prices, named by us, unpublished. To confirm per plan: the name, the weekly limit for In Season (1x assumed) and Linton (unset), monthly billing for Bootcamp and Fitness Together Unlimited, and what sits between the $10 and $60 Fitness Together options.
- **Discount review** groups by the family rate rule (household tier since 2026-11-16: 5% per active member of the Family ID, capped at 25%) and lists members who are not on their household's rate. For each non-standard rate the owner decides: keep, convert to the family rate, or end.
- **Short-run programs** (challenges, Summer 8-week, Vertical Jump, All-Girl Speed & Strength) are not memberships here; they belong in Events.

## Tightening pass (2026-11-14)

Judgement calls made while closing gaps from checkpoint 12. Each is changeable.
- **Waitlist offers: no navigation badge.** The app has no badge or notification pattern in the family or staff navigation, so none was invented. The offer is a callout at the top of the family Home and a card on staff Today instead.
- **An expired offer disappears for the family before the next family is offered the spot.** Reads treat an offer past its expiry as not live at once; the spot is passed on only by a sweep (any camps page view, any registration, the nightly job). In between, the event can show a spot nobody holds; a registration attempt runs the sweep first, so it cannot be taken out of turn.
- **The demo offer lasts 14 days, not 24 hours.** The seeded "Sample: Small Group Sprint Clinic" uses a 336-hour offer window so the demo screens are not empty the day after seeding. The default for real events is still 24 hours.
- **Staff Today offer card shows no phone number.** It links to the athlete's profile (where contact details are permission-checked) and names the billing account.
- **Go-live: an optional integration that is not set up is "Not applicable", not "Not started".** PayPal, Hawkin, Google Calendar and TeamBuildr are optional; counting them as undone would keep "N of M done" below full for a gym that never uses them.
- **Go-live: PayPal is proven by a payment PayPal confirmed, not by a webhook count.** `webhook_events` has no organization column, so only a transaction on this organization's books counts.
- **Go-live: the visitor-address item blocks only on positive evidence.** The hub always trusts the first `X-Forwarded-For` value and has no setting. It blocks only when a hosted server (not demo, https) has at least 5 recent sign-ins and none carries an address. When addresses do arrive it cannot tell whether the proxy replaces the header, so a person attests it (`proxy_header_checked`). Still open for Rod's host: which proxy hop to trust, and whether to build that as a setting.

## Import hardening before the Bill and Attendance files (2026-11-15)

Judgement calls. Each is changeable.
- **A row the database refuses is rejected, not fatal, for the Zen Planner grid presets only.** Each row commits in its own savepoint. Hawkin, TeamBuildr, wearables, generic and GoHighLevel imports keep all-or-nothing commits: a Hawkin sync moves its checkpoint forward on commit (a dropped test would never be fetched again) and a TeamBuildr questionnaire is built from several rows (dropping one would store a partial answer set).
- **Any failure that is about the row rejects the row**, including a plain exception while handling its data, not only database constraint errors. The alternative (abort on anything unexpected) is what stopped the real membership commit. Connection, serialization, resource and wrong-query failures still abort everything.
- **A blank Att. cell means "not a visit" and is skipped; an Att. value that is neither yes nor no rejects that row.** Skipping an unreadable value would silently lose a visit; counting it would invent one.
- **A bill with no Due Date is filed under its Bill Date, then its Payment Date**, and says so on the row. `zp_bills.due_date` stays required (no migration); a bill with no date at all is rejected for that row.
- **Unreadable money is empty, never 0, and "45.00 CR" is treated as unreadable** rather than guessed to be a credit.
- **The Bill grid's Number column is trusted as the bill number; the Attendance grid's is not trusted alone.** Bills need a stable id so a re-import does not duplicate them, and the validate step warns when more than 5% of rows share one. Attendance folds the number into the row's natural key, which is safe whether it is a record number or the person's number.
- **Name-only matches are a suggestion with their own bulk button, for the Membership, Bill and Attendance grids only.** A name that exactly one person in Teamwork carries, with no conflicting birth date, is offered (never linked silently); staff confirm them all in one step that states what it does. The Person grid and other sources keep the stricter rule, because they can create people and a wrong link there merges two humans.
- **The 20,000-row tests run in the normal suite** (about a minute and a half; `ZP_VOLUME=0` skips them).
- **No clock override in the app.** To run the browser suite on another weekday, `scripts/e2e-at.sh` runs the database, the seed, the server and the test runner under libfaketime with one shared offset. Nothing in `src/` reads a test clock, so there is nothing that could be switched on in production; the cost is that the script needs root, the `faketime` package and its own PostgreSQL cluster, and the browser's own clock stays real.

## Stripe as the money mover only (2026-12-01)

Decision (owner): the hub keeps its own billing engine. Invoices, renewals, the family rate and other discounts, and Indiana sales tax are computed and stored by the hub; Stripe moves the money. Memberships are not moved to Stripe Subscriptions (the provider-subscription option stays available per membership, off by default) and Stripe Tax is not adopted.

What follows from it:
- The amount sent to Stripe is always the hub's bill total. A taxable retail sale charges subtotal plus the hub's tax; Stripe's automatic tax stays off (checked in test mode).
- An issued bill is never changed by a payment, a refund or a webhook.
- **One pinned API version** (`2026-11-18.endive`) for every call, raised deliberately together with the dashboard webhook endpoint.
- **Payment methods on hosted pages are decided in the Stripe dashboard**, not in code. Code names a method type only where the call is for one known type (saving a card or a bank account, charging a saved method, the card reader).
- **"Stripe did not answer" is never recorded as "nothing was charged."** Such a charge or refund stays open and is asked again with the same idempotency key.
- **Card reader: server-driven Terminal**, settled only by the verified event. The hub never creates Locations or registers readers.

Judgement calls made here, each changeable:
- A test-mode key on a production deployment makes the deployment expect test events (useful for a pilot); a live event there is rejected.
- A rejected webhook from the wrong mode is answered 200 so Stripe stops retrying it; it is listed on Billing > Providers.
- After a declined card on the reader the desk starts a new payment; the old PaymentIntent is cancelled by a job, not reused.
- Automatic re-asks for an unanswered charge or refund stop after about a day; a person then presses Check with Stripe or looks in the dashboard.

Open items for the owner:
1. Activate the Stripe account for live payments (business details, bank account).
2. Create the webhook endpoint (test first, then live) at API version `2026-11-18.endive` with the events listed on Billing > Providers; put its signing secret in `STRIPE_WEBHOOK_SECRET`.
3. Create a restricted key with the permissions listed in `docs/modules/billing.md` and use it instead of the standard secret key.
4. Decide which payment methods the hosted pages offer (today the test account offers card, Link, Klarna, Cash App Pay and Amazon Pay) and whether Link should be on at all.
5. Choose card reader hardware (it must be a model Stripe lists as supporting server-driven payments; the simulated reader used in the check was an S700), order it, register it to a Location, then choose it under Settings > Payments.
6. Pay one bill and save one card on Stripe's hosted pages by hand in test mode: the one part automation could not do.

## Phone line: Twilio voice and the missed-call text (2026-12-09)

Built because the gym's number is moving from GoHighLevel to the owner's own Twilio account. Call flow chosen by the owner: ring his phone first, then voicemail, and text a caller who was missed. Detail in `docs/modules/crm-messaging.md` under "Phone line (Twilio voice)". Nothing here has run against a real Twilio account or call.

- **FLAG FOR THE LAWYER: the missed-call text is sent without an earlier opt-in.** The basis recorded on every such delivery is `missed_call_reply`: one reply to a call the person just placed to the gym. It is its own category, not marketing, and no other send can use it. Whether this basis is enough under the TCPA and carrier rules, and the exact wording (who is texting, how to opt out), need a lawyer's confirmation. Until the owner ticks the wording as approved it is labelled sample text and go-live readiness blocks while the text is on.
- The missed-call text is **off by default**. Turning it on is the owner's decision.
- It is sent **regardless of quiet hours**, because the person called a moment ago. All other messages keep their quiet hours.
- It is never sent to a number that replied STOP, including a number that is not on file (a number-level flag, reason `sms_stop`, cleared by START), nor to a number belonging to anyone who opted out of texts, nor to a hidden, toll-free, premium or foreign number, nor directly to a minor athlete.
- At most one text per number per window (default 24 hours), enforced by a database exclusion constraint. A text recorded as "not configured" still uses the window, so a number is not texted twice once texts are switched on.
- A caller is matched to a person or lead only when exactly one record has that number. Otherwise the call stays unmatched.
- Settings live in `organizations.settings.phoneLine`. No new capability: `settings.manage` changes the phone line, `crm.manage` sees calls. No new environment variables: voice reuses `SMS_ACCOUNT_SID` and `SMS_AUTH_TOKEN`.
- Voicemail audio stays in Twilio; the hub stores the recording id and plays it through its own route. Every play is written to the audit log.
- Migration `0039_voice` ends with two hand-written statements (the exclusion constraint `phone_calls_one_text_back_per_window` and the check `phone_calls_text_back_order`) because drizzle-kit cannot express an exclusion constraint.

Open items for the owner:
1. Confirm the missed-call text with a lawyer (basis and wording), then tick it as approved and turn it on.
2. Confirm the text should ignore quiet hours, including for a call at night.
3. Confirm the ring time (default 20 seconds) is shorter than your own phone's voicemail.
4. Replace the sample voicemail greeting; decide whether a paid Twilio transcript is wanted.
5. Decide how long voicemail recordings are kept in Twilio (the hub does not delete them).
6. Register A2P 10DLC in Twilio before real texts, then follow the setup steps and make the three test calls.

## Calendar links, recommended training times, after-activity check and tracking (2026-12-15)

Built at the owner's request: an athlete shares a link to their practice schedule, games, private training and school workouts; everything shows in one calendar; Teamwork recommends training days and times; a short check follows each outside event; coaches can show that they are watching the workload. Detail in `docs/modules/anywhere.md` sections 7 to 11. Nothing here has fetched a real provider's calendar feed, and no worker is deployed to run the two new jobs.

Owner decisions:

- **Reading a calendar from an address is now supported (owner, 2026-12-14).** This reverses the earlier line in the Anywhere doc that said pasting an address was not supported. File upload still works and needs no key.
- **Primer lift (owner, 2026-12-14).** Training the day before a game is encouraged. The day before a game or tournament is ranked up and carries the visible text label "Primer lift". My first draft had a sample rule that avoided the day before a game; that rule is removed, not switched off. The owner switch "Recommend a primer lift the day before a game" is on by default. The label text is not editable. The same label is shown on a session already booked on such a day, worked out when the page is read.
- **Rest and travel days exist only when a person marks them (owner, 2026-12-14).** No title, no calendar type and no gap in the schedule makes a day a rest or travel day. A linked calendar may suggest look-alikes as unticked boxes in the preview; nothing is marked until a person ticks one.
- **The feature is mainly for tracking (owner clarification).** Added: one "All activity" record per athlete, a coach workload board, coach review with an optional note, and a weekly view for guardians. These reuse the existing load numbers in `src/lib/science`; no new formula was added.

Decisions taken while building, for the owner to confirm or change:

- **Data model.** A link (`anywhere_calendar_links`) owns its events directly: `anywhere_events.calendar_link_id`, with `season_id` now nullable and a check that exactly one of the two is set. Reason: a linked calendar spans seasons and refreshes on its own; hanging it under a typed-in season would let a sync touch hand-entered events. Hand-entered seasons are unchanged. Events are kept in a rolling window of 30 days back and 180 days ahead.
- **Preview before anything appears.** The feed is fetched once, parsed and held on the link row as a preview. Confirming writes events from that preview with no second fetch. A preview nobody confirms is thrown away after 24 hours together with its stored address.
- **Sync rules.** Events match by UID. A changed time or title updates the same row. An event that left the feed and is still ahead is removed. A past event that has an after-activity check is never deleted, and past events are not rewritten. A kind a person corrected by hand survives later refreshes.
- **Removing a link** erases the stored address and upcoming events. Days that were logged stay under the link's label. Linking the same calendar again takes those days back by UID, so there is no second event and no second check.
- **The address is a secret.** It is encrypted with AES-256-GCM using a key derived from `CALENDAR_TOKEN_KEY` (the same variable as Google Calendar tokens, with its own derivation label so the two never share a key). Without the variable the screen says linking is not configured and nothing is fetched or stored. The address is never written to logs or audit summaries; screens show the host and the last four characters only. Replacing, renaming and removing are audited.
- **Fetching.** https only (`webcal://` is rewritten to https). The host is resolved and refused when any address is loopback, private, link-local, carrier NAT, multicast, a cloud metadata address or an IPv6 form of those; the connection is made to the address that was checked. At most 3 redirects, each checked again. No cookies, no credentials, a plain user agent, 10 seconds, 256 KB, calendar or plain text only. Addresses inside a file are text and are never followed. The fetcher is an injected interface; under vitest the default fetcher refuses to run.
- **Preview fetches are capped per person (added at merge review, 2026-12-15).** A preview makes the server open an address a person typed even when nothing is saved afterwards, and discarding a preview frees the slot, so the 6-link cap alone did not bound it. One person may have 12 addresses fetched for a preview in an hour (new links and replaced addresses together). The count is held in memory per server process, like the Showcase page limit; the demo generator and injected test fetchers are not counted.
- **Limits (constants, not owner settings):** 6 links per athlete, a refresh about every 20 hours, 120 requests per job run with the rest queued, "Refresh now" once per link per 10 minutes, failure backoff 6, 12, 24 hours and so on up to 7 days.
- **Demo data.** Hosts ending in `.example` are answered by an in-process sample generator, and only in demo mode. No demo or test touches the network.
- **Two new event kinds,** `private_training` and `school_workout`. Their load is written as an outside session in the existing "Sport" origin, so existing load screens and numbers include them without change.
- **After-activity check storage.** One row per event day in `anywhere_after_checks`. Minutes and effort live only in the one `activity_sessions` row; a body spot lives only in the existing body map; a sharp pain answer raises the existing pain report and task. An unanswered question is NULL, never 0. Every scale has a database check. The old "How was practice?" form and the new check write the same load row.
- **Who may answer.** The athlete, their assigned coach, and a guardian only when the athlete is under 13. This reuses the existing `training.log_at_home` rule in `policy.ts`. A guardian's answer is stored and shown as "logged by a parent". **Awaiting owner confirmation** that under 13 is the right line here.
- **Who may read.** Health answers follow `health.read`. Minutes, effort and the self-review text follow `training.read`. A guardian without health access can answer effort and text only, and never sees body spot or pain answers.
- **Recommendations read the schedule only.** `training_slot_recommendation_v1` is in the formula registry. It does not read wellness answers, soreness, pain reports, injury notes or load numbers, and a test proves a severe pain report does not change the output. The screen says so in one line. It never books, charges, files a request or sends a message; each suggestion links into the normal booking flow.
- **How suggestions are ranked.** Never suggested: a game or tournament day, a day a person marked rest or travel, a day already booked at Teamwork, a day that would pass the most days in a row, and any session closer to an outside event than the minimum gap. Inside a week the order is: a day with a bookable session that keeps the gap, then a primer day, then a day with nothing else on it, then the day furthest from other gym days, then the earlier date. A primer day with no bookable session ranks below any day that has one. An event with no end time is assumed to last 120 minutes.
- **Coach review is only ever a person's act.** "Reviewed" is shown only after a staff member with `training.write` on that athlete presses the button. Opening a page marks nothing. The optional note is at most 300 characters, visible to the athlete and to guardians who can see the record, and its text is not copied into the audit summary. Changing the answers clears the review and the note, so a coach sees the new answers. Marking a check that is already reviewed with no new note changes nothing. "Mark all reviewed for this week" audits each check and puts the note on the newest one.
- **All activity and the workload board store nothing.** They are read from existing rows. A Teamwork session that was attended but has no effort recorded is listed with minutes and effort "not recorded" and adds nothing to load. An outside event with no answer is listed as "not answered" and adds nothing to load. The board lists athletes with something on record in the last two weeks and says how many are not listed. Its warning flag is the existing load alert, not a new rule.
- **Reminder.** Off by default with sample wording. When on, an hourly job sends at most one message per athlete per recipient per local day through the existing messaging pipeline, with its consent and quiet-hour rules. No test or seed sends anything.
- **Room for device data.** The activity record keeps "recorded by" as an open list so a watch or tracker source can be added later without a schema change. Nothing reads a device today.
- **Migration** `0040_calendar` ends with hand-written check constraints (scales, one owner per event, the review fields).

Not built, or not verified:

- Fetching a real provider's feed (Google, Apple, TeamSnap and the like) has not been tried. Only the injected fetcher and the sample generator are tested.
- School break calendars were added afterwards as a separate change: see the next entry. No real school's feed has been read.
- A CSV export of checks is not built.
- At most 200 events are read from one file. A changed single date of a repeating event (RECURRENCE-ID) is skipped.
- The workload board reads athletes one at a time and has not been load tested.

Open items for the owner:
1. Confirm a parent may answer the after-activity check for a child under 13, and that 13 is the right age.
2. For athletes 13 to 17 the reminder can go to the guardian, but only the athlete can answer. Keep that, or let the guardian answer too?
3. The "note for the coach" is treated as training text, so a guardian without health access can read it. Confirm, or move it under health.
4. Confirm or change the sample values: 3 hours between an outside event and a session, 6 days in a row at most, 2 gym sessions a week, a 48 hour window for the check, 3 days before an unreviewed check is shown as waiting.
5. The days-in-a-row rule can rule out every day in a full week. Keep it as a hard rule, or make it advice?
6. An imported event whose title is not recognised is still filed as a game. Would "other" be the safer default?
7. Write the reminder wording before turning the reminder on.
8. Try one real calendar address from each provider your families use before announcing this.

## School calendars and days off (2026-12-15)

Owner request (2026-12-14): athletes come from several school systems and colleges with different breaks, and the calendar should show each athlete's school breaks. Detail in `docs/modules/anywhere.md` section 12.

What holds:

- **Dates come only from a person.** A day off exists because a staff member typed it, or because a staff member confirmed an event read from the school's own calendar feed. Every row records who. The database refuses a typed row with no person behind it and a feed row with no feed event behind it.
- **Nothing is published automatically.** Reading a feed, the daily refresh and the nightly job only queue entries for staff. The refresh may move the dates of an entry staff already confirmed, because that entry is the school's own event; it never adds a visible day off, and it never changes or deletes a typed one.
- **No real school's dates are anywhere in the code, the seed, the tests or the docs.** The demo uses "Sample County Schools" and "Sample College" with dates relative to today.
- **A day off is shown, nothing more.** It is not a rest day, it does not block a recommendation or the Primer lift, and it changes no booking.
- **One optional rule uses it,** off until the owner enters a time (no default was invented): on school days, sessions that start before that time are not recommended to athletes linked to a K to 12 calendar. A confirmed break or no-school day lifts it for that athlete and the reason says so. Weekends are not school days. Early release is information only. Recommendations still read the schedule only.

Decisions taken while building, for the owner to confirm or change:

- **Who keeps the school calendars:** staff with `schedule.manage` (owner, admin, operations). It is the closest existing capability to "keeps the calendar"; `settings.manage` would have shut out the front desk. The school-day time itself is with the other recommendation rules (owner and admin).
- **Who sees the planning list** (`/training/anywhere/schools`): staff with `reports.operational` (owner, admin, operations, coaches). It shows counts of linked athletes, no names.
- **"My school isn't listed" is typed ranges only.** The design allowed either a personal calendar link of a new type or typed ranges. I built typed ranges for one athlete and left the link type out: a personal link would publish a school's whole feed onto a calendar with no person confirming which events are days off, which is the thing the feature is meant to prevent. Staff see the typed school names with counts and can turn one into a shared calendar in one step.
- **Two lists for a feed.** Titles that look like days off wait in a ticked "Waiting for you to confirm" list; other all-day events sit in a closed, unticked list so a missed one can still be confirmed. An e-learning or remote day is never suggested. Two columns were added for this (`suggested`, `dismissed_at`).
- **A confirmed feed entry whose event left the feed stays** until a person removes it. A school dropping an event from its feed is not proof the day off was cancelled.
- **Set aside means set aside.** An entry staff set aside or removed is kept (hidden) while the event is on the feed, so the next read does not queue it again.
- **No new job.** School feeds are read at the end of the existing "Linked calendars" run, at most 30 requests, each feed about every 20 hours, "Read the feed now" once per 10 minutes.
- **Same fetcher, same parser, same secret handling** as an athlete's linked calendar. The parser now keeps the last day of a multi-day all-day event, capped at 121 days; a longer span is read as its first day only.
- **The school-day rule applies only through a shared K to 12 calendar.** Days typed for one athlete lift the rule on those days but do not switch it on, because a typed school has no kind.
- **Limits (constants):** 4 schools per athlete, 30 typed ranges per athlete, 300 entries per school, 121 days per entry, 8 weeks on the planning list.
- **Migration** `0041_school_calendars` is separate from `0040_calendar` and ends with hand-written check constraints.
- **Demo data** for the two sample schools is seeded only when `CALENDAR_TOKEN_KEY` is set, like the rest of the calendar demo. The school-day rule is left off in the demo.

Not built, or not verified:

- No real school's feed has been read. Only the injected fetcher is tested.
- A summer break is longer than one entry allows (121 days is enough for most, but not all); type it as two entries if needed.
- The rule knows nothing about a school's actual hours, half days or e-learning days.
- There is no notice to staff when new feed entries are waiting, other than the badge on the settings page and the job summary.
- Changing a feed entry's dates by hand is not offered (the dates follow the feed); remove it and type it instead.

Open items for the owner:
1. Confirm that operations staff may keep the school calendars, and that coaches may see the planning list.
2. Decide whether to use the school-day rule, and the time.
3. Should a college calendar ever switch the school-day rule on? Today it does not.
4. Try the feed of each local school system before relying on it; most publish a PDF, which means typing the dates in.

## Open decisions for Rod (calendar links and tracking, 2026-12-15)
The current behaviour is listed first. Each answer is a setting or a small change.
1. A parent may answer the after-activity check only for an athlete under 13. Is 13 the right age, and should parents answer at all?
2. For ages 13 to 17 the reminder can go to the guardian, but only the athlete can answer. Keep that?
3. The "note for the coach" is treated as training text, so a guardian without health access can read it. Keep, or move it under health?
4. Sample values in Settings > Calendar: 3 hours between an outside event and a session, at most 6 days in a row, 2 sessions a week, 48 hours to answer a check, 3 days before an unanswered check is called stale. Confirm or change.
5. Days in a row is a hard rule, so in a full week it can rule out every day. Keep it hard, or make it a ranking preference?
6. An imported event whose title is not recognised is filed as a game. Would "other" be safer?
7. The after-activity reminder is off and its wording is labelled sample text. Supply the wording before it is turned on.
8. Operations staff may keep school calendars and coaches may see the planning list. Confirm.
9. The school-day rule is off until a time is entered. Use it, and from what time? Should a college calendar ever switch it on?
10. A marked rest or travel day blocks recommendations, the Primer lift included. Say so if a marked rest day should still show a Primer lift.

## Watches and trackers: plan, nothing built (2026-12-15)
Owner, 2026-12-14: connecting Apple Watch, Fitbit and Samsung watches "would be incredible", and "Apple Watch is by far the main one". Researched the same week; sources were given to the owner in chat.
- **Apple Watch has no server route.** Apple Health data can only be read by an app on the athlete's iPhone. So Apple Watch needs a small Teamwork iPhone app that reads workouts and posts them to the Hub. That needs an Apple Developer organization account (D-U-N-S number, about $99 a year) and a cloud build service, because nothing here can build or test an iPhone app. Not started; waiting on the owner's Apple enrollment.
- **Samsung Health** needs an Android app in the same way; its server route is for contracted partners only.
- **Fitbit and Pixel** go through Google's Health API. The older Fitbit Web API is being shut down in late 2026. The scopes are restricted, which means Google verification and a yearly security assessment that Google prices in the hundreds to low thousands of dollars; without it the app is capped at 100 users.
- **Garmin** has a free Health API for approved businesses, by application.
- **Strava is ruled out:** its API terms appear to forbid showing an athlete's data to a coach.
- **Aggregators** (one integration for many brands) charge per user, pass the data through their own servers and still need a phone app for Apple and Samsung. Not chosen.
- **Order of work, once started:** (1) the Hub's receiving end: device workouts (type, start, end, minutes, average and peak heart rate, calories, distance), consent from the athlete or parent, matching to a calendar event so one day is never counted twice, and optional "from your watch" typed fields until a device is connected; workouts only, with sleep and resting heart rate left out unless the owner asks; (2) the iPhone app, with the owner as first tester through TestFlight; (3) Fitbit and Garmin, each showing "not configured" until its credentials exist.
- **Limits carried over:** no device credentials in the repo or in chat, no athlete data sent to a third party without the owner's decision, and under-13 accounts are often restricted by the device makers.

## Watches and trackers: the receiving end (2026-12-15)
Built: step (1) of the plan above, for Apple Watch. The iPhone app (step 2) is not started, so nothing below has been used by a real phone. Details in `docs/modules/anywhere.md` section 13; the phone contract is `docs/DEVICE-API.md`. Every number here is a constant in code (`src/lib/anywhere/device-common.ts`, `device-match.ts`, `device-http.ts`), not a setting, except the one owner switch.

**Scope and consent**
- Workouts only, one summary each: type, start, end, active duration, average and highest heart rate, active calories, distance, source name. Sleep, resting heart rate, HRV, heart rate samples, routes and body measurements have no column and are ignored if sent.
- One owner switch, "Families may connect watches and trackers", in Settings > Calendar, **off by default**. Off means no codes, pairing refused, syncing paused; nobody is disconnected and nothing is deleted. The demo seed turns it on for the demo organization only.
- Consent wording is **sample text**, version `sample-2026-12-15`, labelled on the page and in go-live readiness. The version is stored with each code and connection, together with who agreed, when and in which role.
- Who may connect: 18 and over, the athlete; 13 to 17, the athlete or a guardian; under 13, a guardian only. No birthday on file is treated as under 13. The guardian needs training, booking and form-signing rights on the athlete. Staff never connect for someone.
- Who may stop: plain "Disconnect" by the athlete at any age, a guardian who could connect, an owner or admin, or the phone. "Disconnect and delete watch data" by whoever could consent, or an owner or admin.
- "Disconnect and delete watch data" works on the whole athlete, not one phone: all phones disconnected, unused codes ended, all watch workouts hard-deleted. Typed data stays; where a person had rated a watch workout, the typed effort stays on a row with empty minutes (load "not known").
- A phone's "deleted" list removes the Hub's copy of that workout and the load row that existed only for it.

**Pairing and tokens**
- Code: 8 characters from `ABCDEFGHJKMNPQRSTVWXYZ23456789`, shown `XXXX-XXXX`, 10 minutes, single use, SHA-256 at rest. A new code ends the previous unused one. At most 6 codes an hour per athlete, 3 phones per athlete.
- Link: `teamworkhub://pair?code=...&hub=<origin>`; also as a QR picture made on the server.
- Token: 32 random bytes (base64url), shown once, SHA-256 at rest, erased on disconnect. No expiry.
- With the switch off, a valid code answers `not_enabled` and stays unused; a phone can still read `/me` and unpair.
- Rate limits, in memory per server process: pairing 10 per address and 5 per code in 10 minutes; 200 wrong codes from everyone in 10 minutes pauses pairing; 240 requests a minute per address, 60 a minute per token, 20 wrong tokens per address in 10 minutes.

**Storing**
- Identity is athlete + provider + the phone's id. Resend is a no-op, a change updates in place.
- Times must carry an offset. The workout's day is the gym's local date of its start.
- Heart rate 25 to 250, calories 1 to 20,000, distance 1 to 1,000,000 m, duration 1 second to 24 hours and at most 60 seconds over end minus start. **A zero is refused**, never stored as "not known".
- Accepted from 90 days back to 5 minutes ahead of the Hub's clock. 100 workouts and 100 deletions per request, 256 KB.
- Activity type from a fixed list of 31; unknown names are stored as "other" with the first 60 characters kept.
- Nothing logs a token, a code or a request body; the audit trail holds counts only.

**Matching (`device_workout_match_v1`)**
- Substantial overlap: shared time at least 50% of the shorter of the two windows, and at least 5 minutes.
- Automatic only when exactly one timed item (an outside event with start and end, or a Teamwork session booked or attended) overlaps substantially, and no start-only event's assumed two hours also does.
- Asked, never automatic: two or more timed items; a start-only event; and, when nothing was attached, anything with no time that day (untimed event, typed line, On Your Own session, Teamwork load row on a day with no booking). Something with no time does not block the automatic match with the one timed item. (First built stricter, so that any untimed item blocked; changed because the demo showed a practice left unmatched only because a gym session was logged the same day.)
- A match made by the rule stays while its target exists and still overlaps. A person's "yes, it was this" or "something else" is never changed by a sync. A workout a person rated is never attached by the rule; it is offered.
- Two recordings of the same stretch of time: the first received stays, the later one is kept as its duplicate and never shown or counted.
- Attach, detach and rate: the people who may answer the effort question for that athlete, for 30 days back.

**Load**
- An attached workout never has a load row. Typed minutes and effort stay authoritative; watch minutes are shown beside them and prefill the after-activity check's minutes box (marked, editable).
- A workout on its own has no load until one effort answer; that writes one `activity_sessions` row (source `device`, kind `other`), filed under "Outside Teamwork" by `load_origin_v1`. No new load formula.
- Rating is refused while a "was this your practice?" question is waiting, so a practice cannot be rated once there and once in its check.
- A rated workout attached later: its row becomes the event's load row if the event had none, otherwise it is removed. Answering an event's check absorbs a rated workout at the same time. "Did not go" or "cancelled" releases attached workouts.
- Known limit: while a question is waiting, the week's minutes can include both the watch entry and the typed line it may belong to. Load is unaffected.

**Read access and separation**
- Type, times, minutes, distance and match follow `training.read`; heart rate and calories follow `health.read`.
- The recommendation engine does not read device data (tested).
- Go-live readiness line `integrations.watches`: informational, never blocking.

## Open decisions for Rod (watches and trackers, 2026-12-15)
Current behaviour first; each answer is a setting or a small change.
1. **Consent wording.** The page shows sample text. Supply the real wording (and decide who reviews it) before turning the switch on for real families.
2. **Ages.** 13 to 17 may connect on their own without a parent. Under 13 needs a parent. Keep, or require a parent for everyone under 18?
3. **Who sees heart rate and calories.** Only people with health access to that athlete; coaches see them only if their role has health access. Is that right, or should coaches always (or never) see heart rate?
4. **Matching threshold.** Half of the shorter window and at least 5 minutes. Looser attaches more by itself and asks less; stricter asks more.
5. **Events with a start and no end** are never attached automatically; the family is asked. Attach them automatically using the assumed two hours instead?
6. **Coaches and other people's watch entries.** A coach who may log training for an athlete can answer "was this your practice?" and rate effort for them. Keep, or family only?
7. **Deletion.** "Disconnect and delete watch data" keeps effort a person typed for a watch workout, with the minutes blank. Delete those lines as well?
8. **How far back.** The first sync may bring up to 90 days. Shorter?
9. **Parents of 13 to 17.** A parent may connect and disconnect but may not answer questions or rate effort for that age (same as the after-activity check). Keep?
10. **The iPhone app.** Needs the Apple Developer organization account from the plan above; nothing here starts it.

## Front desk pass (2026-12-31)
- **Phone check-in code:** signed with the session secret, tied to the organization and the kiosk's location, good for 15 minutes. It never identifies anyone: the family still signs in and can check in only athletes they may book for. A family without the code cannot take attendance.
- **After signing in** people return to the page they asked for. Only paths inside the app are accepted, so a crafted link cannot send them to another site.
- **Past-due badges** on a roster need the billing view right. Coaches see forms and holds, not money.
- **Movement screen** is health data because a 0 means pain. The page points at pain and left-right differences; it does not call a total "at risk", because the research does not support that.
- **Body weight** can be typed by staff with health access. The audit log records that it changed, never the number.

## Closures, groups and bulk changes (2026-12-31)
- **Closing the gym** cancels classes that have not started, returns credits and sends the normal "class cancelled" notice, one per class. Classes generated later for those days start out cancelled. Staff can still add a one-off class on a closed day (a holiday special). A closure for one location leaves classes with no location alone.
- **Reopening** brings classes back empty. Families were told the class was off, so they choose again. A class covered by two closures returns when the last one is reopened.
- **Coach access:** a coach sees only athletes assigned directly or through a group. Owners, admins and front desk staff can change that; coaches cannot. Archiving a group ends the access it gave.
- **"Everyone in this list"** is worked out again on the server from the same filters as the page, never from ids sent by the browser. The audit log keeps every person affected.
- **The People download** has contact details, groups, tags and guardians. It has no health, payment or note data, and each download is audited.
- **Merging duplicates** is for owners and admins because it widens who sees what. Nothing is deleted: the duplicate is archived with a pointer. A signature seals a form to the record it was signed on, so signed forms keep that name and count for the kept athlete. An opt-out from texts or email on either record wins. Public sharing choices (showcase, wins, news) never move; the merge asks for the records to be swapped instead. Different birthdays, a parent-child link, two working logins, or two spots in one class stop the merge.

## New families asking for a time (2026-12-31)
- **Asking books nothing.** A stranger could otherwise fill the schedule. Staff confirm, and the page says so before and after sending.
- **A given assessment time holds a spot** against bookings, waitlist moves and the public count, until the family is converted or marked lost.
- **Coaches** see the name, age, sport and goals of new families given a time in their own session. Contact details and unanswered requests stay with people who manage leads.
- **A cancelled or moved session makes a task for a new family** instead of an automatic message, unless a rule for it is turned on: they have no login to see a notice in and may not have agreed to texts or email.
- **Any website may show the schedule** once it is on, instead of keeping a list of allowed sites: the page has only what is already public, no forms and no sign-in, so there is nothing to protect by naming sites.

## Monthly class limits (2026-12-31)
- A monthly limit counts the calendar month at the gym (the 1st to the last day), not the billing period. It counts booked, attended and no-show classes, like the weekly limit. **To confirm with Rod:** whether Zen Planner resets "classes every month" on the 1st or on the bill date.
- A plan has a weekly or a monthly limit, not both. Staff can go past it with a reason; families cannot.
