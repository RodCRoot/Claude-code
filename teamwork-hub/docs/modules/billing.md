# Billing module — memberships, invoicing, payments, ledger, refunds/disputes, reconciliation, POS

Owner paths: `src/app/(app)/billing/**`, `src/app/api/webhooks/**`, `src/app/api/payments/**`,
`src/lib/billing/**`, `src/lib/payments/**`, `scripts/seed/billing.ts`, `tests/billing*.test.ts`,
`tests/fixtures/payments/**`.

## Provider research (2026-10-12)

Evidence levels: **verified** = read on the official page during this build; **partial** = some facts
verified, others not; **unverified** = from prior knowledge, not re-checked. No provider API was called
with credentials (none exist).

| Fact | Evidence | Source |
|---|---|---|
| Stripe signs webhooks with `Stripe-Signature: t=…,v1=…[,v0=…]`; `v1` = HMAC-SHA256 of `` `${t}.${rawBody}` `` with the `whsec_` endpoint secret; only `v1` is valid (ignore others to prevent downgrade); compare in constant time; multiple `v1` during secret roll | verified | https://docs.stripe.com/webhooks |
| Libraries default to a 5-minute timestamp tolerance; don't use 0; retries get a fresh `t`/signature | verified | https://docs.stripe.com/webhooks |
| Raw body required; events may be duplicated and arrive out of order; dedupe on event id; don't use `created` for ordering; live retries up to 3 days | verified | https://docs.stripe.com/webhooks |
| Checkout fulfilment must be webhook-driven (`checkout.session.completed`; delayed methods later send `checkout.session.async_payment_succeeded` / `_failed`); `payment_status` `unpaid` means not yet paid; fulfilment must be idempotent and safe concurrently; landing page alone is not reliable | verified | https://docs.stripe.com/checkout/fulfillment |
| ACH Direct Debit: delayed notification, up to 4 business days (T+4; T+2 for eligible); US customers, USD; can fail after success (then arrives as a dispute); disputes up to 60 days, single round; full refunds only, async ≤3 business days; recurring supported; Checkout collects the mandate | verified | https://docs.stripe.com/payments/ach-direct-debit |
| Subscriptions: statuses `incomplete`, `incomplete_expired`, `trialing`, `active`, `past_due`, `canceled`, `unpaid`, `paused`; provision on `invoice.paid`; `invoice.payment_failed` for failures; with ACH a subscription can go straight to `active` while the PaymentIntent is `processing` | verified | https://docs.stripe.com/billing/subscriptions/overview |
| `Idempotency-Key` header, ≤255 chars, keys may be pruned after ≥24h, mismatched params on reuse error | verified | https://docs.stripe.com/api/idempotent_requests |
| Data migration: new customers first, then existing; PAN import from another processor only through Stripe's Data Migrations team, with customer records + payment data | verified | https://docs.stripe.com/get-started/data-migrations |
| `charge.refunded` carries cumulative `amount_refunded`; `charge.dispute.*` and `payout.paid` payload fields | unverified (field names) | Stripe API reference |
| PayPal webhooks: headers `paypal-transmission-id/-time/-sig`, `paypal-cert-url` (+ `paypal-auth-algo`); postback to `/v1/notifications/verify-webhook-signature` with `webhook_id` and the event "posted back exactly as it was received", or self-verify via CRC32 + cert; postback unsupported for mock events | verified | https://developer.paypal.com/api/rest/webhooks/rest/ |
| PayPal `verification_status` enum `SUCCESS` / `FAILURE` (required field of the verify response) | verified (OpenAPI schema, 2026-10-12) | https://developer.paypal.com/api/webhooks/v1/schema.json |
| Orders v2: `POST /v2/checkout/orders`, capture `POST /v2/checkout/orders/{id}/capture`; `intent` CAPTURE/AUTHORIZE; order statuses CREATED/SAVED/APPROVED/VOIDED/COMPLETED/PAYER_ACTION_REQUIRED; capture statuses COMPLETED/DECLINED/PARTIALLY_REFUNDED/PENDING/REFUNDED/FAILED, pending reasons incl. ECHECK; `PayPal-Request-Id` header for idempotency; `payment_source.venmo` exists | verified (OpenAPI schema) | https://developer.paypal.com/api/orders/v2/schema.json |
| `PayPal-Request-Id` retention window | unverified | — |
| PayPal Subscriptions bills at regular intervals; overview page does not list funding sources | partial | https://developer.paypal.com/docs/subscriptions/ |
| Pay with Venmo: US merchants + US buyers, **USD only**, **must use the JavaScript SDK**, buyer needs the Venmo app (mobile Safari iOS / Chrome Android; desktop QR); "Save Venmo during purchase" Yes, "Save Venmo for purchase later" **No**; recurring/subscriptions not mentioned | verified | https://developer.paypal.com/docs/checkout/pay-with-venmo/ |
| Vaulted Venmo: US only, eligibility review, later orders without the vault attribute for "subsequent or recurring transactions"; Venmo not fully supported in sandbox; RDA data needed; merchant-initiated recurring not described; Subscriptions API not mentioned | partial | https://developer.paypal.com/docs/checkout/save-payment-methods/during-purchase/js-sdk/venmo/ |
| PayPal refunds `POST /v2/payments/captures/{id}/refund`; `CUSTOMER.DISPUTE.*`, `PAYMENT.CAPTURE.*` event names | unverified | — |

### Provider subscriptions & Venmo SDK research (2026-10-12, second pass)

Read with WebFetch / the published OpenAPI files during this build. No account, key or sandbox was used.

| Fact | Evidence | Source |
|---|---|---|
| Checkout Session `mode=subscription` takes recurring Prices in `line_items` (max 20 recurring); a Customer is created automatically in subscription mode; `customer_email` prefills; `client_reference_id` ≤200 chars; `metadata` | verified | https://docs.stripe.com/api/checkout/sessions/create |
| `subscription_data.metadata`, `subscription_data.description` (≤500), `subscription_data.billing_cycle_anchor` = "a future timestamp to anchor the subscription's billing cycle", `subscription_data.proration_behavior` `create_prorations`/`none` "resulting from the billing_cycle_anchor", `trial_end` ≥48h ahead | verified | https://docs.stripe.com/api/checkout/sessions/create?query=subscription_data |
| That `billing_cycle_anchor` + `proration_behavior=none` makes Checkout charge nothing until the anchor (first invoice $0) | **unverified** (inferred from the parameter text) — we ignore $0 provider invoices either way | — |
| Prices: `lookup_key` ≤200 chars, `product_data` creates the product inline, `recurring.interval`/`interval_count`; list prices filters by `lookup_keys` (≤10) | verified | https://docs.stripe.com/api/prices/create, https://docs.stripe.com/api/prices/list |
| Subscription object: status enum `incomplete`, `incomplete_expired`, `trialing`, `active`, `past_due`, `canceled`, `unpaid`, `paused`; `cancel_at_period_end`, `cancel_at`, `metadata`; **`current_period_start/end` live on `items.data[]`** | verified | https://docs.stripe.com/api/subscriptions/object |
| Update subscription: `cancel_at_period_end` "cancel at the end of the current period"; `cancel_at` timestamp or `min_period_end`/`max_period_end` | verified | https://docs.stripe.com/api/subscriptions/update |
| Invoice: `parent.subscription_details.subscription` and `.metadata` ("immutable snapshot of the subscription metadata at the time of invoice finalization", invoices on/after 2023-06-29); `billing_reason` enum incl. `subscription_create`/`subscription_cycle`; line `period` gives the service period; `amount_paid`; `payments` (not `payment_intent`) on current API versions | verified | https://docs.stripe.com/api/invoices/object |
| Subscription events: `customer.subscription.created` (may be `incomplete`), `.updated`, `.deleted` ("subscription ends"), `.paused`/`.resumed`; `invoice.paid` → provision; `invoice.payment_failed`; `invoice.payment_action_required` (customer authentication); `past_due` → ask payer to update details; `canceled`/`unpaid` → revoke; `canceled` is terminal; `incomplete_expired` never bills; retries governed by Dashboard settings / Smart Retries | verified | https://docs.stripe.com/billing/subscriptions/webhooks |
| Refund/dispute → subscription mapping on API ≥ `2025-03-31.basil` needs the Invoice Payments API (charges no longer carry `invoice`) | verified (not implemented: subscription refunds/disputes go to staff via the existing charge path only when the provider txn id matches) | https://docs.stripe.com/billing/subscriptions/webhooks |
| PayPal Subscriptions v1 endpoints: `POST /v1/billing/plans`, `POST /v1/billing/subscriptions`, `GET /v1/billing/subscriptions/{id}`, `POST /v1/billing/subscriptions/{id}/cancel` (204; body `reason` required), `/suspend`, `/activate`; `PayPal-Request-Id` on create calls, "The server stores keys for 72 hours" | verified (OpenAPI schema) | https://developer.paypal.com/api/subscriptions/v1/schema.json |
| Plan: required `product_id`, `name`, `billing_cycles`, `payment_preferences`; cycle `frequency.interval_unit` DAY/WEEK/MONTH/YEAR + `interval_count`, `tenure_type` REGULAR/TRIAL, `sequence`, `total_cycles` 0 = infinite; `pricing_scheme.fixed_price {value,currency_code}`; `payment_preferences` defaults `auto_bill_outstanding=true`, `payment_failure_threshold=0` | verified (OpenAPI schema) | same |
| Subscription: `plan_id` required; `custom_id` ≤127 chars; `start_time`; `subscriber.email_address`; `application_context` (return/cancel URL, `user_action` SUBSCRIBE_NOW) is marked **DEPRECATED**; statuses `APPROVAL_PENDING`, `APPROVED`, `ACTIVE`, `SUSPENDED`, `CANCELLED`, `EXPIRED`; `billing_info.next_billing_time`, `last_failed_payment` | verified (OpenAPI schema) | same |
| Create-subscription response link `rel: "approve"` | **unverified** (not in schema/guide; the guide documents the JS SDK `createSubscription` button flow instead) | https://developer.paypal.com/docs/subscriptions/integrate/ |
| Catalog product: `POST /v1/catalogs/products`, required `name`, `type` PHYSICAL/DIGITAL/SERVICE | verified (OpenAPI schema) | https://developer.paypal.com/api/catalog-products/v1/schema.json |
| Webhook names `BILLING.SUBSCRIPTION.CREATED/ACTIVATED/UPDATED/EXPIRED/CANCELLED/SUSPENDED/PAYMENT.FAILED`, `PAYMENT.SALE.COMPLETED` ("a payment is made on a subscription"), `PAYMENT.SALE.REFUNDED/REVERSED` | verified | https://developer.paypal.com/api/rest/webhooks/event-names/ |
| `PAYMENT.SALE.COMPLETED` resource fields `id`, `billing_agreement_id`, `amount.total`, `amount.currency` | **unverified** (no schema/sample on the pages read) | — |
| PayPal subscription funding sources: guide names PayPal and debit/credit cards; Venmo not mentioned; v6 SDK reference lists a PayPal subscription session but no Venmo subscription session | verified (absence) | https://developer.paypal.com/docs/subscriptions/integrate/, https://developer.paypal.com/sdk/js/reference/ |
| Venmo button: SDK `https://www.paypal.com/sdk/js?client-id=…&enable-funding=venmo`; "Venmo is available in the US only"; mobile experience needing the Venmo app; sandbox needs `buyer-country=US` (sandbox only) | verified | https://developer.paypal.com/docs/checkout/pay-with-venmo/integrate/, https://developer.paypal.com/sdk/js/configuration/ |
| Standalone button: `paypal.Buttons({ fundingSource: paypal.FUNDING.VENMO })`, render only if `button.isEligible()` | verified | https://developer.paypal.com/docs/checkout/standard/customize/standalone-buttons/ |
| SDK `createOrder` returns an order id from the server; `onApprove(data.orderID)` captures on the server (v5 standard flow). The v6 SDK documents `onApprove` "capture or authorize the payment on your server" with `data.orderId` | partial (v6 verified; the v5 callback names we use are from prior knowledge + standalone-buttons sample) | https://developer.paypal.com/sdk/js/reference/ |

**Venmo decision:** Venmo recurring for memberships is **not verified**, so the UI never offers it for
recurring billing. The verified recurring alternatives are Stripe Billing (card / ACH) and PayPal
Subscriptions. Venmo is one-time only, through the PayPal JS SDK button page
`/billing/invoices/[id]/venmo` (see "Venmo checkout" below); the redirect adapter still refuses and points
there. The same matrix appears in the UI at `/billing/providers` (`src/lib/payments/{stripe,paypal,index}.ts → capabilities()`).

## Design

- **Catalog.** `products` and immutable `product_versions`. A price or terms change creates a new version.
  The previous open-ended version is closed the day before the new one starts. A DB trigger (`0002`)
  rejects any edit to a version's terms or its deletion; only `effective_to` may be set. Sibling
  discount %, trial, commitment, notice, credits/period, expiry and unlimited are stored on the version.
- **Memberships.** `billing_provider` is one of:
  - `manual`: Teamwork Hub invoices each period. The payer can pay online or offline.
  - `none`: complimentary.
  - `stripe` / `paypal`: provider subscriptions (see "Provider subscriptions" below). Linked through `provider_subscription_id` only by a verified webhook; never renewed by Teamwork.
  - `external_zenplanner`: imported. These are **never** invoiced, renewed, plan-changed or cancelled here.

  Holds pause renewals and credit grants; a period whose start falls inside a hold is deferred to the
  day after the hold. Plan changes take effect now or are scheduled for the first renewal on or after the
  effective date. Cancellation date = max(request + notice, end of commitment + 1 day). Staff can override it
  only with a reason, and the override is audited. Every change writes `membership_events`. See "Teamwork
  membership policies" below for anchoring, stubs, holds, in-season and the family discount.
- **Renewal job** `billing.generate_renewals` (`src/lib/billing/renewals.ts`). It locks due memberships
  with `FOR UPDATE SKIP LOCKED`. Each period is idempotent through the unique
  `(membership_id, period_start)` index and the invoice idempotency key `membership:<id>:<periodStart>`.
  The job then syncs statuses: on_hold, cancelled at `cancel_at`, and past_due when an open invoice is
  past its due date.
- **Invoices.** Numbers come from a per-org sequence (`TW-000001`) under an advisory lock. Totals are
  computed server-side. Balance = total − settled money, **derived from `transactions`**. Pending money
  is shown separately and is never counted as paid. An invoice moves to `paid` only when settled money
  covers it. Entitlements then apply: credits through `grantCredits` with
  `sourceInvoiceLineId` + `invoice-line:<id>`, so a grant happens at most once. Membership activation
  happens at the same point.
- **Payments.** The adapter interface lives in `src/lib/payments/provider.ts`, with Stripe, PayPal, Venmo and
  Manual implementations. Checkout is created on the server. The amount is the invoice balance. The
  idempotency key is `checkout:<attemptId>`. An open attempt for the same amount is reused. Live keys are
  refused unless `APP_MODE=production`. Without credentials no attempt is created and the UI shows
  `<NotConfigured>`.
- **Return URL** `/api/payments/return` is read-only and shows "We're confirming your payment". For PayPal
  it may request a capture, but records still change only on a verified webhook.
- **Webhooks** (`src/lib/billing/webhooks.ts`):
  1. Verify the raw body. A rejection is recorded as `rejected:<uuid>`, so a forged delivery can never claim the real event id.
  2. Insert into `webhook_events`. The unique `(provider, event id)` makes duplicates no-ops.
  3. Process under a row lock in one transaction.
  4. Attempt states are monotonic: terminal states never move, and in-flight states only move forward.
  5. An amount or currency mismatch marks the attempt `failed`/`amount_mismatch`, creates a high-priority task, and grants nothing.
  6. A refund or dispute that arrives before its charge raises `DeferError`. The event is retried through job `billing.reprocess_webhook` with backoff, up to 8 times, and then marked failed.
  7. Stripe `charge.refunded` is cumulative, so only the delta is recorded.
- **Pending bank payments.** These are written as a `pending` transaction. Org setting `pendingBankPaymentPolicy`:
  - `grant_on_settlement` (default): nothing is granted until the payment settles.
  - `grant_on_pending`: entitlements are granted at pending. If the payment later fails, a task is created.
- **Manual payments.** Allowed methods are cash, check, personal Venmo, Zelle and other. A reference and the recording user are required. These are always `staff_attested`; DB CHECK constraints make it impossible for a manual row to be `provider_verified` or unattributed. A manual payment is refused while provider money is pending, to prevent double collection.
- **Refunds.**
  - Requires `billing.refund` (owner/admin).
  - Manual payments, or the "offline" option, are recorded as staff_attested with a reference.
  - Provider refunds go through the adapter with an idempotency key. If the provider is not configured the refund is recorded as `blocked_config` and nothing is sent.
  - Money entries are written only on the verified refund webhook.
  - **Credits are never auto-revoked**; a deduped staff task is created.
- **Disputes.** These create a `dispute` reversal transaction (−amount). A `won` close adds a `dispute_reversal` (+amount). An urgent task is created.
- **Reconciliation** (`/billing/reconciliation`) shows:
  - verified vs attested vs pending totals, and totals by method;
  - pending payments older than `pendingAlertDays` (default 5);
  - open or failed attempts;
  - webhook events, including unmatched/rejected/failed ones;
  - refunds, disputes and payouts;
  - invoice-vs-ledger mismatches.
- **POS.** Counter sales of non-membership products. Sales use a walk-in payer account, or a payer +
  athlete when credits are involved. Tracked stock is checked under row locks on the product and its
  variants. `inventory_movements` records receive, adjust (note required), return and sale, each with
  the variant when the product has variants. The sale screen shows subtotal, sales tax and total
  before the sale is confirmed. Voiding an unpaid sale puts its stock back (a `return` movement).

## Sales tax (migration `0037_retail`, owner's decision 2026-11-23)

This is software, not tax advice. It records and applies what staff set; it does not decide which
goods are taxable.

**Settings.** One rate for the organization, in basis points (700 = 7.00%), kept in
`organizations.settings.salesTax = { rateBps, label, confirmed }` (`src/lib/billing/sales-tax.ts`).
Default 7.00%, labelled "Indiana state sales tax", shown as "Needs confirmation" until an owner or
admin saves it. Settings, Payments, "Sales tax" card; `settings.manage` (owner, admin) only; audited
as `billing.sales_tax.rate` with before and after. A rate of 0 or an empty field means no tax.

**Taxable switch.** `products.taxable`. Owner's rule (2026-11-23): physical goods are taxed, food and drink (for example ready-to-drink protein) are exempt. A retail product created on Billing → Products starts taxable unless staff tick "food or drink exempt from sales tax"; products created by imports or seeds, and every product that existed before, start untaxed. Only retail
products can be switched on: the switch is shown only on retail rows of Billing, Products,
`setProductTaxable` refuses other kinds, and the table has a CHECK (`products_taxable_retail_ck`).
Memberships, training, camps, session packs, drop-ins, assessments, trials and one-time add-ons
cannot be taxed. `billing.manage` (owner, admin, operations); audited as `billing.product.taxable`.

**The rule** (`src/lib/billing/tax.ts`, pure integer math, also used by the sale screen preview):

1. A bill line is taxable only if its product is a retail product marked taxable at the moment the
   bill is created. `createInvoiceRecord` looks this up from the line's product version; no caller
   or form field can set it. A free-text line (no product) is never taxed. The flag is copied to
   `invoice_lines.taxable`, so later product changes do not touch the bill.
2. A price discount on the bill (`discount_minor` minus the credit part) is spread over all its
   lines in proportion to their amounts (largest remainder, whole cents, stored in
   `invoice_lines.discount_minor`). A taxable line is taxed on its amount after its share.
3. Credits are not price discounts. The family rate sibling credit is passed as `creditMinor` and
   never lowers the tax. Referral rewards applied to an open bill after it was issued lower the
   amount due and leave the tax as issued.
4. Rounding is **once per bill**: tax = (sum of taxable amounts after discount) x rate, half up to the
   cent. Stored in `invoices.tax_minor`, with `invoices.tax_rate_bps` (the rate used) and
   `invoices.taxable_minor` (the amount it was applied to). The bill's tax is then split back over
   the taxable lines (`invoice_lines.tax_minor`) so the lines always add up to the bill.
   Per bill rather than per line because the existing invoice code already totals and discounts at
   bill level, and it avoids the cent drift of rounding each line.
5. `total_minor = subtotal_minor - discount_minor + tax_minor`.
6. `tax_rate_bps` is null when the bill has no taxable line (membership bills, packs, imported
   history, everything before 0037). Those bills show no tax row.
7. The tax is fixed when the bill is issued. A bill created as a draft is recomputed once, at the
   rate in force when it is issued (audited with before and after). A rate change, or switching a
   product off, never alters an issued bill.
8. Bills imported from Zen Planner (`zp_bills`, and any invoice with `source = 'imported'`) are
   history only and are never taxed.

Worked example: a taxable $25.00 shirt and an untaxed $12.00 bottle with a $3.70 discount. The
discount splits $2.50 / $1.20. Taxable amount $22.50, tax at 7.00% = $1.575, rounds to $1.58.
Total $37.00 - $3.70 + $1.58 = $34.88.

**Where it shows.** Front desk sale screen (subtotal, tax, total before confirming), Family Shop
card and order page, invoice page (tax row with rate and taxable amount, "Taxable" on the line),
printable bill and receipt ("(T)" on taxable lines, tax row), family bill pages (they show the bill
total, which includes tax). Every payment path (hosted checkout, Venmo, autopay, charge now, offline
payment) charges the bill balance, which is derived from `total_minor`, so the tax is in the amount.

**Refunds.** `refunds.tax_minor` records the sales tax given back with each refund, and
`refunds.invoice_line_id` the line it was for when staff named one (the refund form offers the
choice on bills that carry tax). For a line: refund x line tax / (line price after discount + line
tax). For the whole bill: refund x bill tax / bill total. Half up, never more than the tax not yet
refunded, and a refund that returns the rest returns exactly the remaining tax. A refund started in
the provider dashboard (seen only by webhook) uses the whole-bill proportion.

**Reports.** `sales-tax` "Sales tax collected" (Reports, Money; `reports.financial` = owner, admin,
operations): by month, rate(s) in effect, bills with tax, taxable sales, tax collected, the part on
unpaid bills, taxable sales refunded, tax refunded, net tax; a written definition of each column on
the page; CSV export. **Accrual basis**: a bill counts in the month it was issued, paid or not,
like the Invoiced report; void and draft bills are excluded; refunds count in the month the refund
was recorded. `retail-sales` "Retail sales by item": units, sales before tax and tax by item and
variant. "Invoiced (billed)" gained an "of which sales tax" column. "Collected revenue" and the
scoreboard money figures are money received and therefore include tax; they are not split.

## Retail variants (sizes) and per-variant stock

`product_variants` (`src/lib/billing/variants.ts`): a retail product has one option (name in
`products.option_name`, default "Size") and an ordered list of variants, each with a label, an
optional SKU, an optional price override (`price_minor`; empty = the product's price in effect that
day) and an active flag. Labels are unique per product, case-insensitive. A product without variants
behaves exactly as before.

- **Managing** (Billing, Products, "Sales tax and sizes" on a retail row; `billing.manage`): add one
  or several labels, rename, change SKU or price, move up or down, deactivate or reactivate. A
  variant with any sale or stock movement cannot be deleted, only deactivated; an unused one can be
  deleted. All audited (`billing.variant.*`).
- **Stock** is per variant when the product tracks inventory: `inventory_movements.variant_id`. The
  product page and the point of sale show a table by variant with a product total. Counts of 2 or
  fewer are highlighted (the rule the point of sale already had); zero shows "out of stock".
- **Unassigned stock.** Movements recorded before a product had variants keep `variant_id` null and
  show as "Unassigned". Nothing is guessed. Staff move it to a variant with "Assign unassigned ..."
  on the point of sale (`moveStock`: two `adjust` movements with a required note; the product total
  does not change). Unassigned stock is not sellable. New stock for a product with variants must
  name a variant.
- **Selling.** A product with active variants must be sold as one of them, at the front desk and in
  the Family Shop. The bill line reads "Teamwork T-Shirt, Size M" (`<product>, <option> <label>`) and
  carries `invoice_lines.variant_id`. Selling at zero stock is not allowed for tracked items (the
  existing rule).
- **Oversell protection.** `priceSaleItems` locks the product rows and their variant rows
  `FOR UPDATE` in id order, then reads the stock, then the sale writes its movement in the same
  transaction. Four concurrent sales of the last one of a size: exactly one succeeds (tested).
- A manual invoice cannot carry a product that has active variants; it sends staff to the point of
  sale. (Manual invoices never moved stock, before or now.)

## Teamwork membership policies (`src/lib/membership-policy.ts`)

Values live in `organizations.settings.membershipPolicy` (defaults + provenance in `membership-policy.ts`;
owners/admins edit them at Settings → Membership policy, where values listed in `unconfirmed` show a
"Needs confirmation" badge until confirmed). Migration `0012_bill_membership_policy` (additive) adds
`product_versions.classes_per_week`, `memberships.kind/commitment_starts_on/commitment_ends_on`, hold request
fields (`requested_on`, `request_channel`, `override_reason`, `kind`, `related_membership_id`,
`makeup_bucket_id`), CHECKs, and keeps the product-version immutability trigger covering the new column.
Tests: `tests/billing-membership-policy.test.ts`.

- **Weekly class caps.** A version with `classes_per_week` resolves to entitlement `weekly`. `bookSession` /
  waitlist promotion lock the membership row and count the athlete's membership-paid bookings
  (booked/attended/no-show; cancelled never) in the ISO week, Monday 00:00 → next Monday 00:00 in facility time
  (DST-safe). Over the cap: use session credits if any, else refuse with "Maya's 2x/week plan already has 2
  sessions booked the week of Mar 2." Staff can pass `capOverride {reason}` (audited). Bookings it covers have
  `entitlement_source = 'membership'`.
- **Billing on the 1st + stub.** Monthly plans anchor to `billingAnchorDay` (1st); never the start day. A
  mid-month start (or a restart after a hold) bills a stub from that day to the day before the next anchor,
  priced by `prorationMethod` (`computeStub`). Staff see `previewMembershipStart` before confirming on
  /billing/memberships and can override the stub amount with a reason (audited). Weekly plans (College) bill
  every 7 days from the start, no stub.
- **Commitments.** `commitment_starts_on` = first full period (the 1st after a stub); `commitment_ends_on` =
  start + months − 1 day. After it, the membership keeps its version (committed rate), the renewal job records
  `commitment_ended` once, and cancellation only needs notice. Nothing ever creates a new commitment.
  This is the member agreement's rule (a fixed term rolls to month-to-month at the committed rate; it never
  renews into another fixed term). Proven for 6- and 12-month terms billed well past the term end in
  `tests/billing-agreement-rules.test.ts` and `tests/billing-membership-policy.test.ts`. Imported Zen Planner
  memberships are not billed here; the ones Zen Planner is set to renew into another term are listed in the
  import's discount review (`docs/modules/imports-exports.md`).
- **Holds.** Firm restart date required; start may be backdated only to `requestedOn` (date the family sent
  it; channel recorded). Cap `holdMaxMonthsPerMembershipYear` × 31 days per membership year (anniversary of
  start); override needs a reason. A hold is never a cancellation. Already billed: if the invoice for the
  period containing the request date was paid before the request, the money is kept and unused sessions
  (cap × days/7 from the request date to period end, minus attended/no-show) become a `hold_makeup` credit
  bucket usable from the restart date and expiring `punchCardExpiryMonths` after issue. Automatic only for
  ≥12-month commitments that are active; otherwise a staff task (staff can grant with a reason).
- **Makeup rule.** `hold_makeup` credits can only be spent on a day the athlete has a live, not-held
  membership (`activeMembershipOnDay`, enforced in `resolveEntitlement` and credit reservation).
- **In season.** `startInSeason`: an `in_season` hold pauses the regular membership and a new `kind='in_season'`
  membership with explicit start/end (`cancel_at` = end + 1, DB CHECK) bills for the window, then expires.
  Regular billing resumes the day after; its commitment is unchanged. 12-month members are capped at
  `inSeasonMaxMonthsPer365Days` × 31 days in any rolling 365-day window (override with reason).
- **Cancellation.** Effective = max(request + notice, commitment end + 1); notice = version's own if set,
  else policy (30). Channel recorded. `cancellationPreview` shows effective date, last bill date, remaining
  periods/amount and open balance (membership page).
- **Family rate (household tier).** Owner's rule, decided 2026-11-16 (relayed through his Zen Planner session);
  it replaced the flat 10% per payer account. Code: `src/lib/billing/family-rate.ts`; tests:
  `tests/billing-family-rate.test.ts`.
  - **Household, not payer.** Head count is taken over `household_members` (person ↔ household; the athlete is
    found through `athletes.person_id`). Imports build these households from the Zen Planner Family ID. The payer
    account plays no part: siblings billed to two accounts get the rate, two households that share a payer do not.
    Anyone in the household with an athlete record and an active membership counts, a parent included.
  - **An athlete in no household** is a household of one: no rate, never grouped with anyone.
    **An athlete in two households** (separated co-parents) gets the rate of the household with more active
    members; households are never merged.
  - **Rate** = `familyDiscountStepPercent` (5) × active members in the household, 0 below 2: 2 → 10% each,
    3 → 15% each, 4 → 20% each. Every active member gets the same rate, as a "Family discount N%" discount row
    on the membership.
  - **Active** = at least one hub membership with status `pending`, `trialing`, `active` or `past_due`.
    Not-started (pending) counts, as in the owner's exports; past due counts (the family is still enrolled, and
    dropping the tier would raise the siblings' price because one bill is late). `on_hold`, `cancelled` and
    `expired` do not count. A membership on hold also loses the rate while held. An athlete whose regular
    membership is on hold for an In Season term still counts through the In Season membership.
  - **Cap.** `familyDiscountCapPercent` (default 25, flagged "Needs confirmation"; the owner stated no ceiling).
    A household past it (6 members at 5%) gets the cap, and staff get a high-priority task "Family rate capped
    at 25% for <household>" (`tasks`, source `billing`, related to the household, one per household and head
    count). Both numbers are in Settings → Membership policy.
  - **Recalculation.** `syncFamilyDiscount(tx, actor, orgId)` recalculates every household in the organization
    and reprices every membership whose rate is out of date, not only the one that changed. It runs on sign-up
    (`createMembership`, the guided sign-up flow), immediate cancel, hold start, hold removal, In Season start,
    Stripe/PayPal status changes, and twice in the daily renewal job (before billing, after hold statuses are
    refreshed; and after billing, once memberships that ended have been closed). The daily run is also what
    picks up a person moving household (no staff screen moves a person between households today; imports and
    their undo do). Idempotent: a second run writes nothing. One run per organization at a time (advisory lock).
  - **Timing (owner's decision, 2026-11-23).** Rod, in his words: "immediately. You can prorate the sibling for
    a bill credit for the remainder of the billing period w/ discount so it can be applied to next months bill.
    Just throw that in as an 'added perk' for the upsell process". Code: `src/lib/billing/family-credit.ts`;
    tests: `tests/billing-family-credit.test.ts`.
    - *The rate itself* changes on the membership the moment the event happens, as before. A bill is priced from
      it when the bill is issued; **a bill already issued is never re-priced**.
    - *Rate goes UP (sibling credit).* When a recalculation raises the rate on a hub-invoiced membership whose
      current billing period is already billed, that member gets a bill credit:
      `credit = round(base × (new % − old %) ÷ 100 × days remaining ÷ days in period)`.
      - `base` = the amount billed for the membership for that period **before discounts** (the bill's subtotal;
        for a partial first month, the partial amount). The family rate is a percent of that amount.
      - `days remaining` = the day the rate changed through the last day of the billed period, **both included**.
        `days in period` = first through last day of the billed period, both included. A change on the first
        day credits the whole period; on the last day, one day.
      - One rounding, half up to the cent (`Math.round`, the rule `percentOf` uses).
      - `old %` = the highest rate the period has already had: the rate before the change, the rate the bill
        was priced with (`invoices.family_rate_percent`), or the rate of an earlier credit for the same bill.
        So a rate that drops and comes back inside one period is not credited twice.
      - "The day the rate changed" is the day the recalculation ran: the day the new membership was created
        (also when it starts later, and in the guided sign-up flow the day the plan was chosen), the day a hold
        ended, or the day of the daily job.
      - Worked example: Ada is billed $129.00 for 1 to 30 November at 0%. Her brother enrols on 16 November, so
        the household goes to 10%. Days remaining 16 to 30 = 15 of 30. Credit = 12900 × 10% × 15 ÷ 30 = $6.45.
        Her December bill is $129.00 − $12.90 (10%) − $6.45 = $109.65. The brother's own first bill is already
        at 10%, so he gets no credit.
    - *Where the credit lives.* One `account_credit_ledger` entry, kind `family_rate_credit`, tied to the
      membership (`membership_id`) and to the bill it was earned on, with a `family_rate_credit` membership event
      and an audit entry recording household, old and new percent, period, days, base and amount.
    - *How it is used.* `billPeriod` takes the outstanding credit off that membership's **next bill**
      automatically: it is added to the bill's discount, written to the ledger as `applied_to_invoice`, named in
      the bill's memo ("Family rate credit: $6.45 off this bill, ...") and shown as its own "Family rate credit"
      row on the bill and the printable receipt. It is never a payment, and nothing is refunded in cash.
    - *Credit larger than the next bill.* The bill goes to $0 (and is then marked paid like any $0 bill), never
      below; the rest stays in the ledger and comes off the bill after. The memo says how much is carried.
    - *Who gets none.* The newcomer (their first bill is already at the new rate). A member whose first bill is
      not issued yet. A membership on another discount (no stacking, so no family rate and no credit). Imported
      Zen Planner memberships (never touched). Stripe/PayPal subscription memberships: staff get the existing
      task, which now says that no credit was created because the hub cannot take one off a provider's bill.
      Complimentary memberships (no bills).
    - *Idempotent.* A second recalculation or daily job finds the rate unchanged and writes nothing; the ledger
      entry also has a unique key per membership, billed period and new rate.
    - *Setting.* Settings → Membership policy → "Family rate: credit existing members when the rate goes up
      mid-period" (`familyRateSiblingCredit`, on by default, decided by the owner so not flagged). Off: a higher
      rate only shows on the next bill. Turning it on later does not hand out credits for rises already past.
    - *Rate goes DOWN* (a member cancels, goes on hold, expires). The hub's reading of "immediately": the rate
      on the membership drops at once and **the next bill is at the lower rate; nothing is charged or clawed
      back for the period already billed**, and a credit already earned is kept. The owner described a credit
      for the gain only, and a top-up charge mid-period would be a surprise bill.
    - *Order inside the daily job (unchanged).* A hold that starts or ends by date is applied before that day's
      bills. A scheduled cancellation or an In Season expiry is applied after them, so a sibling billed that
      same day gets the higher tier once more and the lower tier from the bill after.
    - *The upsell ("added perk").* One sentence in the sibling helpful offer (family text and staff evidence,
      with the estimate), in the staff "Preview first bill" box on Billing → Memberships (with the estimated
      credit per existing member), and on the plan step of the guided sign-up flow (a family sees estimates only
      for members on its own billing account). Sample wording, not contract text. No message is sent.
    - *Known limits.* The credit is granted when the new membership is created. If that membership is withdrawn
      before it ever starts, the credit is not taken back (once per billed period at most). Voiding a bill does
      not return the credit that came off it. The sibling credit is its own pool in the ledger
      (entries with a `membership_id`): it is not part of the payer's general account credit balance on the
      Referrals screen, and staff cannot spend it on another invoice by hand.
  - **Left alone.** A membership carrying any other discount is not stacked or replaced (its athlete still
    counts). Stripe/PayPal subscription memberships are not changed (the provider amount is fixed); staff get a
    task. **Zen Planner-billed (imported) memberships are never re-priced, billed or otherwise touched, but a
    current one counts toward the household's head count** (setting `familyRateCountsZenPlannerMembers`, on by
    default, awaiting Rod's confirmation). Without that, a family moved to hub billing one child at a time reads
    as a household of one and the moved child loses the rate.
  - **Old settings.** A saved flat `familyDiscountPercent` is ignored and dropped on the next save (a saved 0
    still means "off"). No database migration.
  Open for Rod in `DECISIONS.md`: imported memberships counting. Timing was decided on 2026-11-23 (above).
- **Restart nudges.** Each hold / in-season term enqueues `automation.evaluate` (trigger
  `membership_restart_upcoming`, deduped `restart_nudge:<holdId>`, run at restart − `restartNudgeDaysBefore`,
  09:00 local) plus a deduped staff task. Families are messaged only if an enabled automation rule exists;
  delivery stays gated by messaging rules.
- **Declines.** `classifyDecline` (`src/lib/billing/declines.ts`) maps provider codes/messages to "card needs
  updating" vs "retryable"; payment exceptions show the label and the app-first family text (sample wording).

## Exported for other modules

- `paymentExceptions(tx, orgId, { today?, limit? })` → `PaymentException[]`, for the staff dashboard (`src/lib/billing/reconciliation.ts`).
- `billingJobHandlers(db?)` → handlers for `billing.generate_renewals` and `billing.reprocess_webhook` (`src/lib/billing/jobs.ts`). **The worker must register them.**
- `scheduleRenewals(tx, orgId, today)`: enqueues the daily renewal run, deduped per org per day.
- `createInvoiceRecord`, `settleInvoiceIfCovered`, `applyInvoiceEntitlements`, `invoiceMoney`: for bookings that need to bill (source `booking`).
- `viewablePayerIds`, `payablePayerIds`, `assertCanViewPayer`, `assertCanPayPayer` (`src/lib/billing/access.ts`).

## Zen Planner cutover plan

1. Imported memberships are created as `external_zenplanner` (Zen Planner keeps charging). They are excluded from renewals, checkout, invoicing, plan changes and cancellation.
2. Connect Stripe in sandbox and verify webhooks end to end (`stripe listen --forward-to …/api/webhooks/stripe`).
3. For each member, pick the first date Zen Planner will **not** bill, and stop the Zen Planner recurring charge.
4. On the membership page, use **Cut over**. It requires ticking "Zen Planner charge stopped", a first bill date of today or later, and (since the sign-up flow) a signed membership agreement plus an active saved payment method, or a written reason to skip those two (see `payments-autopay.md`). Billing switches to `manual` and the anchor is set to that date. The step is audited and recorded as an event.
5. Payment details cannot be exported by us. Payers re-enter them on hosted checkout, or Rod arranges a PAN migration through Stripe's Data Migrations team.

## Provider subscriptions (Stripe Billing / PayPal Subscriptions)

Code: `src/lib/billing/subscriptions.ts` (domain + webhook application), adapters `stripeSubscriptions` /
`paypalSubscriptions` behind `SubscriptionProviderAdapter` (`src/lib/payments/provider.ts`), UI card
`src/app/(app)/billing/memberships/[id]/_billing-method.tsx`. Tests: `tests/billing-subscriptions.test.ts`
with fixtures in `tests/fixtures/payments/subscriptions.ts` (mocked `fetch`; signed Stripe fixtures; PayPal
verification answered by a mocked verify-webhook-signature call).

1. **Start (staff, `billing.manage`).** Allowed only for a live, Teamwork-invoiced (`manual`) membership with a
   next bill date, no scheduled cancellation, no current/upcoming hold and no other open request. Without
   credentials nothing is written and the card shows `<NotConfigured>`. Otherwise:
   - A `provider_subscription_requested` membership event is written first (`requestId`, amount, first charge date).
   - Price/plan per **product version × net period price × currency**, cached in `provider_plans`.
     Stripe: looked up by `lookup_key = twhub:<org>:<version>:<amount>:<currency>`, else created with
     `product_data`. PayPal: catalog product + ACTIVE plan (`total_cycles: 0`).
     Idempotency key `plan:<org>:<version>:<amount>:<currency>` (PayPal adds `:product` / `:plan`).
   - Stripe: Checkout Session `mode=subscription`, `subscription_data.metadata {membership_id, request_id}`,
     `billing_cycle_anchor` = local midnight of the next Teamwork bill date (+`proration_behavior=none`) when
     that date is in the future. PayPal: `POST /v1/billing/subscriptions` with `custom_id = <membership>.<request>`,
     `start_time` = next bill date, approve link. Idempotency key `subscription:<requestId>`.
   - Staff share the approval link with the payer. **Nothing changes locally yet.**
2. **Link (verified webhook only).** The first signed event that names the subscription and matches an open
   request (metadata/custom_id, or the PayPal subscription id we got back) sets `billing_provider`,
   `provider_subscription_id` and `next_bill_date = NULL` under a row lock. Not linked, with a high-priority
   "cancel it at the provider" task: no request, a withdrawn/failed request, a membership already linked to
   another subscription, a non-`manual` or ended membership.
3. **Never billed twice.** The renewal job selects only `billing_provider='manual'` (now also reports
   `skippedProviderBilled`). DB CHECKs (`0005_bill_provider_billing_guard`): a stripe/paypal membership has
   `next_bill_date IS NULL` and a `provider_subscription_id`. `createInvoiceRecord` refuses provider-billed
   memberships except for the verified provider ingest. Holds, plan changes and the plain cancel are refused
   for provider-billed memberships (they would not change what the provider charges).
4. **Money.** `invoice.paid` / `PAYMENT.SALE.COMPLETED` → one local invoice (`<provider>-invoice:<id>`,
   period from the Stripe line period; for PayPal sales, the day after the last provider-paid period or the
   handed-over bill date), one `provider_verified` settled transaction (unique provider txn id), then the
   existing `settleInvoiceIfCovered` → `grantCredits` with `invoice-line:<id>` (credits from the product
   version) + membership activation. If Teamwork already invoiced that period, the money is applied to that
   invoice instead; if it was already settled a "paid twice — refund one" task is raised. Amount ≠ plan's net
   price → task (money is still recorded). $0 provider invoices are ignored (no period billed).
5. **Status sync.** `customer.subscription.*` / `BILLING.SUBSCRIPTION.*` map to local status
   (`active`, `trialing`, `past_due` incl. Stripe `unpaid` and PayPal `SUSPENDED`, `paused` → `on_hold`).
   `invoice.payment_failed` / `BILLING.SUBSCRIPTION.PAYMENT.FAILED` → `past_due` + task;
   `invoice.payment_action_required` → task. Ordering: each applied status records the provider event time
   (`provider_status` event); an older event is ignored. A failure for an invoice already paid is ignored.
   `cancelled`/`expired` memberships never change again. `incomplete_expired` with no provider payment hands
   billing back to Teamwork at the original date.
6. **Cancel at period end (Teamwork → provider).** Stripe `cancel_at_period_end=true`; PayPal `cancel`
   (no further cycles). Idempotency key `cancel:<membership>:<sub>`. `cancel_at` = day after the paid-through
   date; the membership runs to it and the daily status sync ends it. Notice/commitment terms still apply
   (override needs a reason). Unconfigured → refused, nothing sent.
7. **Switch back to Teamwork invoices.** Open request → withdrawn (a late approval is refused + flagged).
   Linked → provider stops at period end; on the provider's cancellation (Stripe `customer.subscription.deleted`,
   or immediately after PayPal's 204) the membership returns to `manual` with `next_bill_date` = day after the
   paid period, without being cancelled.

## Venmo checkout (`/billing/invoices/[id]/venmo`)

- Renders only when PayPal is fully configured (`PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`).
  The client id is passed to the page (it is public); the secret stays on the server.
- Loads `https://www.paypal.com/sdk/js?client-id=…&currency=USD&intent=capture&components=buttons&enable-funding=venmo`
  (+`buyer-country=US` in sandbox only) and renders `paypal.Buttons({ fundingSource: paypal.FUNDING.VENMO })`
  only if `isEligible()`; otherwise it explains the requirements.
- `POST /api/payments/venmo/order` (session + same-origin + `canPay`) creates the order server-side for the
  invoice balance (USD only), `PayPal-Request-Id = checkout:<attemptId>`, no `payment_source`.
- `POST /api/payments/venmo/capture` captures server-side; PayPal's capture response (authenticated
  server-to-server) goes through the same idempotent, amount-checked `applyPayment` path as a verified
  webhook (`applyVerifiedPayment`). `PENDING` stays pending; amount mismatch is never granted. The later
  `PAYMENT.CAPTURE.COMPLETED` webhook is a no-op (same capture id). The browser never reports "paid".
- One-time only; the page states US / USD / Venmo app requirements and that recurring Venmo isn't offered.

## Stripe: how the hub talks to it (hardened 2026-12-01)

The hub keeps its own invoices, renewals, discounts and Indiana sales tax and uses Stripe only to move money (decision recorded in `DECISIONS.md`). Stripe Tax is not used and memberships are not moved to Stripe Subscriptions by default.

### One client, one pinned version

Every Stripe call goes through `src/lib/payments/stripe-http.ts` (`stripeRequest`). It

- sends `Stripe-Version: 2026-11-18.endive` from the constant `STRIPE_API_VERSION`. That is the newest version on 2026-12-01 and the test account's default; the request shapes and the event parser were checked against it in the sandbox. It was chosen over an older version because the code already read the current invoice shape, and because pinning the newest one means the dashboard default and the code agree today.
- has a 30 second timeout (8 seconds for the read-only reader lists that render settings pages);
- sorts every failure into **refused** (Stripe answered 4xx: nothing was done) or **outcome not known** (timeout, network error, 429, 5xx, a 409 or `idempotency_error`).

**The dashboard webhook endpoint must be created with API version `2026-11-18.endive`.** An endpoint on another version sends events in another shape than the parser reads. Billing > Providers shows the version, the endpoint URL and the full list of event types to select (`STRIPE_WEBHOOK_EVENTS` in `src/lib/payments/stripe.ts`). When the constant is raised later, raise the endpoint with it and rerun the sandbox script.

Two things the pinned version does differently from what the first build assumed, both found in the sandbox:

- `payment_method_types` is rejected on create calls ("no longer supported"). The replacement is `allowed_payment_method_types`. Setup-mode Checkout also needs `currency`.
- An invoice has no `payment_intent`. The payment is on the invoice's payments (`GET /v1/invoice_payments?invoice=…`).

### Payment method lists

| Call | What is sent | Why |
|---|---|---|
| Hosted Checkout, payment mode (pay a bill) | nothing | Stripe's guidance: the hosted page offers what the dashboard's payment method settings enable. In the test account that is card, Link, Klarna, Cash App Pay and Amazon Pay. **The owner decides in the dashboard which of these families may use.** |
| Hosted Checkout, subscription mode | nothing | same |
| Hosted Checkout, setup mode (save a method) | `allowed_payment_method_types[0]` = card or us_bank_account, `currency=usd` | The family chose "card" or "bank account" in the hub, and a bank account needs the debit authorization they accepted there. |
| Off-session autopay charge | `allowed_payment_method_types[0]` = the saved method's type | It charges one known saved method. Checked in the sandbox: with dynamic payment methods a saved bank account is refused unless ACH happens to be switched on in the dashboard; naming the one type works for card and bank. |
| Card reader | `allowed_payment_method_types[0]=card_present` | Required for Terminal. |

### When Stripe does not answer

A timeout, network error, 429 or 5xx does not mean nothing happened.

- **Autopay** (`src/lib/billing/autopay.ts`): the attempt stays `created` with `failure_code = outcome_unknown`. It blocks every other charge of that bill (the scheduled retry and "Retry now" cannot mint a new idempotency key). It is asked again after 5, 15, 30, 60, 120, 240, 480 and 720 minutes: first the hub looks for a PaymentIntent carrying the attempt id (`GET /v1/payment_intents?customer=…`), and only if there is none does it repeat the request with the same key `autopay:<invoice>:<n>`. The button on the bill reads **Check with Stripe** and acts on that same attempt. Staff get a high priority task that says the outcome is not known. Only a refusal Stripe sent (4xx) fails the attempt and says "nothing was charged".
- **Refunds** (`src/lib/billing/refunds.ts`): the refund stays `requested`. No other provider refund can be started on that payment until it clears. The job `billing.refund_resume` asks again on the same backoff: it looks for a refund carrying our refund id (sent as `metadata[refund_id]`), then repeats the request with the same key `refund:<id>`.
- **A refund that fails later**: `refund.failed`, `refund.updated` or `charge.refund.updated` with status `failed` or `canceled` marks the refund failed, reverses a refund entry that was already recorded on the bill (a positive `refund` entry with the same note, so later cumulative totals still add up), and raises a high priority task to refund the customer another way. Not exercised in the sandbox (no failing refund was produced); covered by `tests/billing-stripe-client.test.ts`.
- **Card reader**: see "Card reader at the desk".

### Subscription invoice payments

`invoice.paid` is completed before it is applied (`stripeAdapter.enrichEvent`): the hub asks `GET /v1/invoice_payments?invoice=in_…&status=paid` and stores that PaymentIntent (or charge) as the payment reference. The invoice id stays in the transaction's note only. Refunds and `charge.refunded` / dispute events therefore match subscription payments. If Stripe cannot be asked, the event is deferred and retried, not stored with a wrong reference. An invoice paid without a card or bank payment (customer balance, marked paid by hand) has no PaymentIntent and keeps the invoice id; it cannot be refunded through the API.

### One Stripe Customer per payer

Payment and subscription Checkout send `customer` when the payer account has a `stripeCustomerId` (created the first time they save a card or bank account) and `customer_email` only when it has none. A payer who pays by Checkout before ever saving a method is still a guest at Stripe for that payment.

### Live and test mode

A correctly signed event whose `livemode` does not match the deployment is stored with status `rejected` and the reason, answered 200, and never applied. The deployment expects live events only when `APP_MODE=production` and the configured key is not a test key; in every other case (demo, staging, production still on test keys) it expects test events. Billing > Providers lists rejected deliveries (bad signature or wrong mode) with a 30 day count. The body of a rejected delivery is not kept.

### Restricted keys

`STRIPE_SECRET_KEY` may be a standard key (`sk_test_…`, `sk_live_…`) or a restricted key (`rk_test_…`, `rk_live_…`). A live key of either kind is refused outside `APP_MODE=production`. A restricted key is recommended for production. Permissions the hub needs, from the calls it actually makes (dashboard resource names may be worded slightly differently; **no restricted key was available to test with**, so confirm with a `rk_test_` key and the sandbox script before going live):

| Resource | Access | Calls |
|---|---|---|
| Checkout Sessions | Write | `POST /v1/checkout/sessions` (payment, setup, subscription) |
| Customers | Write | `POST /v1/customers` |
| PaymentIntents | Write | `POST /v1/payment_intents`, `GET /v1/payment_intents` (list by customer), `GET /v1/payment_intents/:id`, `POST /v1/payment_intents/:id/cancel` |
| Charges and Refunds | Write | `POST /v1/refunds`, `GET /v1/refunds`; charges are read through the PaymentIntent expansion |
| Balance transactions | Read | `expand[]=latest_charge.balance_transaction` (processor fee) |
| PaymentMethods | Write | `POST /v1/payment_methods/:id/detach` |
| Prices, Products | Write | `GET /v1/prices` (lookup key), `POST /v1/prices` with `product_data` (provider subscriptions only) |
| Subscriptions | Write | `POST /v1/subscriptions/:id` (cancel at period end; provider subscriptions only) |
| Invoices | Read | `GET /v1/invoice_payments` (provider subscriptions only) |
| Terminal: Readers | Write | `GET /v1/terminal/readers`, `POST …/process_payment_intent`, `POST …/cancel_action` (card reader only) |
| Terminal: Locations | Read | `GET /v1/terminal/locations` (card reader only) |

Not needed by the hub: Webhook Endpoints, Payouts, Disputes, Events, Balance, SetupIntents (Checkout creates those). The sandbox script additionally reads Balance and Events and uses Terminal test helpers; run it with a standard test key.

## Card reader at the desk (Stripe Terminal, server-driven; migration `0038_stripe`)

Code: `src/lib/billing/terminal.ts`, `src/lib/payments/stripe-terminal.ts`, `src/components/billing/card-reader.tsx`, `src/app/api/billing/terminal/[attemptId]/route.ts`.

- **Settings** (Settings > Payments, "Card reader at the desk", owner and admin): lists the account's readers and locations from the API and stores the chosen reader ids and labels in `organizations.settings.terminal`. The hub never creates a Location or registers a reader; the owner does that in the Stripe dashboard.
- **At the desk**: "Card reader" is a payment choice at the point of sale (the sale is recorded as an open bill, then sent to the reader) and a card on any open bill. The hub creates a PaymentIntent for the bill's exact balance with `allowed_payment_method_types[]=card_present`, `capture_method=automatic`, the attempt and invoice ids in metadata and the idempotency key `terminal:<attempt>`, then calls `POST /v1/terminal/readers/{id}/process_payment_intent`. Sales tax and variants are untouched: the reader is asked for the bill's total, and the bill is not changed by the payment.
- **Waiting for the reader**: the page polls a read-only endpoint every two seconds. The bill is settled only by the verified `payment_intent.succeeded` event (same amount-checked, idempotent path as every other payment); nothing the browser sends can mark it paid. After two minutes the panel suggests cancelling.
- **Cancel**: `cancel_action` on the reader, then the PaymentIntent is cancelled. If the card was already accepted, nothing is cancelled and the panel says the bill will show as paid when Stripe confirms.
- **Failure**: a declined card (`payment_intent.payment_failed`) or a reader that gives up (`terminal.reader.action_failed`) fails the attempt and queues `billing.terminal_cancel_intent`, so the PaymentIntent can never be paid later; the desk starts again with a new one. A busy or offline reader is refused with the reason and the PaymentIntent is closed. If Stripe does not confirm the hand-over, the payment stays "waiting" (a presented card still settles the bill) and staff can cancel. A reader payment left open for ten minutes is closed before a new one starts.
- **Honest states**: "Stripe is not configured", "No card reader is set up", ready, waiting, paid, declined, cancelled, did not complete.
- `payment_attempts.origin` gains `terminal`; `payment_attempts.terminal_reader_id` (new column) names the reader. Payments are recorded with method type `card_present`.

Not built: tipping, receipts printed or emailed by the reader, refunds on the reader (card-present payments are refunded like any other from the bill), offline mode, more than one desk choosing a default reader per device, and Tap to Pay on a phone. While a bill is waiting on the reader, the offline-payment form and the online Pay button are hidden, and the server refuses an offline payment, an online checkout or an autopay charge for that bill until the reader payment settles, fails or is cancelled.

## Stripe sandbox round trips (2026-12-01)

Run with `scripts/stripe-sandbox-check.ts` (usage in the file header) against a Stripe **test-mode** account (`livemode: false`, US, USD, not activated) and a production build of the hub on port 3169 with the fictional demo data. API version `2026-11-18.endive`. The script calls the hub's own functions, then reads the real events from `GET /v1/events` and POSTs each one unchanged to the build's `/api/webhooks/stripe`.

**What was not exercised:**

- **Stripe's own webhook signing and delivery.** No inbound webhook reaches the test machine, so events were signed with a local `STRIPE_WEBHOOK_SECRET`. The dashboard endpoint, its secret and its API version are still to be proven by one real delivery.
- **Paying on Stripe's hosted pages.** The hosted Checkout page loaded in a headless browser with the right amount and the test card was entered, but Stripe asked the automated browser for a CAPTCHA on submit. That was not worked around. So `checkout.session.completed` for a paid session, the hosted setup page and the hosted subscription page were not driven; where a later step needed their result, the same objects were created through the API (marked "API" below). A person can close this gap in a few minutes: pay one bill and save one card on the hosted page with test card 4242 4242 4242 4242 once the test webhook endpoint exists.
- ACH (bank debit) timing and returns, disputes, payouts, a refund that fails later, and a restricted key.

| | Check | Result | How it was exercised |
|---|---|---|---|
| a | Checkout session for a bill is created at the pinned version, exact amount, attempt id in metadata | pass | Hub `startCheckout`, real `POST /v1/checkout/sessions`, read back |
| a | Hosted page paid with a test card | **not done** | Page loaded and card entered in a headless browser; stopped by Stripe's CAPTCHA |
| a | Bill paid exactly once from `checkout.session.completed` | **not done** | Follows from the line above. Covered by signed fixtures only (`billing-webhooks.test.ts`) |
| a | Expired Checkout session: attempt expires, bill stays open | pass | Session expired through the API, real `checkout.session.expired` event re-posted |
| b | Setup-mode Checkout session on the payer's customer, card only | pass | Hub `startMethodSetup`, real `POST /v1/customers` and `/v1/checkout/sessions` |
| b | Saved card becomes active from verified events, last four only | pass | API: SetupIntent on the hub's customer carrying the hub's setup id, confirmed with `pm_card_visa`; real `setup_intent.succeeded` and `payment_method.attached` re-posted |
| b | Off-session autopay success | pass | Hub `chargeInvoiceAutopay` on the saved test Visa; real `payment_intent.succeeded`; bill paid once |
| b | Processor fee recorded ($1.61 on $45.00) | pass | Hub `recordProcessorFee` against the real balance transaction; `charge.updated` queued the lookup |
| b | Off-session autopay decline (`pm_card_chargeDeclined`) | pass | Stripe answered `generic_decline`; attempt failed, bill open, staff task, retry scheduled; real `payment_intent.payment_failed` re-posted |
| b | Off-session autopay, authentication required (`pm_card_authenticationRequired`) | pass | Stripe answered `authentication_required`; attempt failed, bill open, staff task, no automatic retry |
| c | Same idempotency key replayed: one PaymentIntent | pass | Second real `POST /v1/payment_intents` with the attempt's key returned the same PaymentIntent; list by customer shows one |
| c | An unanswered charge asked again finds the existing payment | pass | Attempt set back to `outcome_unknown` locally, hub resume against the real account; still one PaymentIntent |
| d | Partial refund ($10.00 of $45.00) | pass | Hub `requestRefund`, real `charge.refunded` re-posted |
| d | Full refund of the rest; a further refund is refused | pass | Same, cumulative total; `refund.created` / `refund.updated` / `charge.refund.updated` arrive and are ignored as designed |
| d | An unanswered refund can be found again by the hub's refund id | pass | Hub `findRefund` against the real refunds |
| e | Subscription Checkout session on the hub's price and the payer's existing customer | pass | Hub `startProviderSubscription`, real prices and session |
| e | `invoice.paid` stores the real PaymentIntent, not the invoice id; membership linked | pass | API: subscription created on the hub's price and customer with the hub's ids; real `invoice.paid` re-posted; the build resolved the payment with `GET /v1/invoice_payments` |
| e | A subscription payment can be refunded and the refund event matches | pass | Hub `requestRefund` ($5.00), real `charge.refunded` |
| e | Cancelled subscription is reflected | pass | Cancelled through the API, real `customer.subscription.updated` / `.deleted` re-posted |
| f | Taxable retail sale: Checkout asks for subtotal + tax ($36.00 + $2.52 = $38.52), Stripe automatic tax off, Stripe tax $0.00 | pass | Hub point-of-sale sale left open, real Checkout session read back |
| f | Taxable retail sale: the card is charged subtotal + tax | pass (reader) | Not on Checkout (CAPTCHA). On the simulated card reader: $12.00 + $0.84 = $12.84 charged, see below |
| g | Tampered body is refused (HTTP 400, stored as rejected) | pass | A real event body changed after signing |
| g | Duplicate event is recorded as a duplicate | pass | The same real event POSTed again |
| g | A correctly signed event marked `livemode: true` is rejected on a test deployment | pass | Copy of a real event with the flag flipped, locally signed |
| reader | Readers are listed from the API and the chosen one is stored | pass | Real `GET /v1/terminal/readers` |
| reader | Waiting: nothing is paid, a second start reuses the attempt | pass | Hub `startReaderPayment` twice; real PaymentIntent and `process_payment_intent` on a simulated reader |
| reader | Card-present payment settles the bill only from `payment_intent.succeeded`, recorded as `card_present` | pass | `test_helpers/…/present_payment_method`, real event re-posted |
| reader | Cancel on the reader | pass | Hub `cancelReaderPayment`; PaymentIntent canceled, bill open |
| reader | Desk screens in a browser (desktop and 390px): waiting stays waiting after the card until the event arrives, then shows paid; cancel shows cancelled | pass | Playwright on the build with the simulated reader, by hand (not a suite spec); screenshots in `docs/screenshots/stripe/` |

Test objects created in the sandbox on 2026-12-01 (probes while fixing the code plus the script runs), all test mode, tagged `metadata[created_by]=teamwork-hub-sandbox-check` where the API allows: 2 customers, 3 payment methods, 8 SetupIntents, 17 PaymentIntents, 3 refunds, 2 products, 2 prices, 2 subscriptions (both cancelled), 2 invoices, 9 Checkout sessions (all expired), 1 Terminal location and 1 **simulated** reader (created because a simulated reader needs a location; test mode only). No webhook endpoint was created, no account setting was changed, nothing was activated, no receipt or email was sent.

Seen while testing, for the owner: the hosted pages show Link next to the card form (including a "Bank" option that is Link, not the hub's ACH flow) and, on payment pages, Klarna, Cash App Pay and Amazon Pay. All of that is the account's dashboard payment method configuration.

## Known gaps / needs credentials or production review

- **Stripe subscriptions** were exercised in test mode on 2026-12-01 through the API (see "Stripe sandbox round trips"): price, subscription-mode session, `invoice.paid` with the PaymentIntent resolved, refund, cancel. Still to verify: the hosted subscription page itself, and that Checkout `billing_cycle_anchor` + `proration_behavior=none` defers the first charge (the $0 first invoice) with the line `period` matching the handed-over bill date in facility time.
- **PayPal subscriptions were never exercised against a sandbox.** Verify PayPal `approve` link rel, `application_context` (deprecated) still honoured for return URLs, `PAYMENT.SALE.COMPLETED` field names (`billing_agreement_id`, `amount.total`), `start_time` behaviour, and that `BILLING.SUBSCRIPTION.CANCELLED` arrives after our cancel call.
- PayPal sale periods are derived locally (sales carry no service period).
- Subscription plan changes, provider-side pause/hold and trials on provider subscriptions are not supported
  (refused with an explanation); the payer cannot self-start a subscription (staff create the link).
- Venmo SDK page: v5 SDK callbacks (`createOrder`/`onApprove(data.orderID)`) are used; PayPal now documents a
  v6 SDK. Needs a sandbox run on iOS Safari / Android Chrome with the Venmo app.

- Stripe was exercised in test mode on 2026-12-01 (table above). Paying on Stripe's hosted pages and Stripe's own webhook signing were not. No PayPal sandbox call was ever made: `capturePaypalOrder` and the PayPal refund follow the docs only.
- The PayPal refund and dispute event shapes, and the Stripe dispute and payout field names are unverified (Stripe refund events are verified). Validate them with sandbox fixtures before go-live. (`verification_status` SUCCESS/FAILURE is now verified from the OpenAPI schema.)
- Saved payment methods, autopay, fee reporting, membership agreements and the guided sign-up are documented in `payments-autopay.md` (built; configuration required; the Stripe calls were run in test mode on 2026-12-01, see "Stripe sandbox round trips").
- `webhook_events` has no `org_id`. Events are attributed through payment attempts. Payout routing assumes one org per provider account. Unmatched and rejected events are visible to every org's billing staff (they hold no customer data beyond the type and the claimed id).
- Sales tax: one organization rate on retail products marked taxable (see "Sales tax"). Not built: more than one rate, tax-exempt customers, tax on shipping (nothing is shipped), a tax return or filing export beyond the monthly report, and splitting tax out of the Collected revenue and scoreboard figures. A manual invoice cannot be discounted per line; its discount is spread over all lines.
- Partial refunds of ACH are not supported by Stripe; this is not enforced locally.
- Families cannot request holds or cancellations in-app (staff-only actions).

## Family "My Profile" screens
See `docs/modules/zp-parity.md`. Families see the same records under the words they know; staff views are unchanged. Tabs: Family (`/billing`), Memberships, Bills (`/billing/invoices`), Payment Methods (`/billing/payment-methods`), Payment History (`/billing/history`), Documents, Attendance.

Read helpers added to `src/lib/billing/queries.ts` (read-only, scoped by `viewablePayerIds`):
- `billExtras(tx, v, invoiceIds)` → one-line description from the bill's lines and whether the latest online attempt failed (drives the "Failed" status).
- `scheduledBills(tx, v)` → preview of each membership's next bill (date = `next_bill_date`, amount = `periodPrice` net). Only `active`/`trialing` memberships billed by `manual`/`stripe`/`paypal`; skipped when the membership ends or is cancelled on or before that date or a hold covers it. Nothing is created.
- `listPayments(tx, v)` → payments and refunds without staff notes or recorder.
- `listPaymentMethods(tx, v)` → brand, last four, expiry, default from `payment_methods` (never the provider method id).

Bill status shown to families: Paid, Unpaid, Unpaid · past due, Failed (latest attempt failed), Processing (money in flight, not counted as paid), Scheduled (upcoming), Void, Closed (uncollectible). Pay Now appears only when the viewer has `can_pay` on the account, the balance is above 0 and nothing is pending.

Payment Methods is now self-service for people allowed to pay (see `payments-autopay.md`). Not built: family-editable contact profile.
