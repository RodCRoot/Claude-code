/**
 * Manual round trips against a Stripe TEST-MODE account. Not part of any test suite.
 *
 *   pnpm build && NODE_USE_ENV_PROXY=1 PORT=3169 pnpm start        # the hub under test (own database, demo data)
 *   NODE_USE_ENV_PROXY=1 PW_CHROMIUM=/opt/pw-browsers/chromium \
 *     npx tsx --conditions=react-server scripts/stripe-sandbox-check.ts all      # or: a b c d e f g terminal summary
 *
 * What it does, and what it does not prove:
 * - Every hub action (create checkout, save a card, autopay, refund, subscription, point of sale) is the
 *   hub's own code running against the same database as the build under test, with real Stripe calls.
 * - No inbound webhook reaches a private machine. The script reads the real events from `GET /v1/events`
 *   and POSTs each one, unchanged, to the running build's /api/webhooks/stripe, signed with the LOCAL
 *   STRIPE_WEBHOOK_SECRET. So the parser sees real payloads, but Stripe's own signing and delivery (and
 *   the dashboard endpoint's API version) are NOT exercised.
 * - Hosted pages are driven with a headless browser when they can be reached.
 *
 * Safety: refuses to run unless APP_MODE is not production, the key is not a live key and
 * `GET /v1/balance` says livemode=false. Creates test objects only, tagged
 * metadata[created_by]=teamwork-hub-sandbox-check, with fictional names and @example.com addresses.
 * NODE_USE_ENV_PROXY=1 is only needed where outbound HTTPS goes through a proxy.
 */
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, desc, eq, sql } from "drizzle-orm";
import { db, getPool } from "../src/db";
import { invoices, jobs, memberships, organizations, paymentAttempts, paymentMethods, payerAccounts, payerBeneficiaries, products, productVersions, refunds, tasks, transactions, users, webhookEvents } from "../src/db/schema";
import type { Viewer } from "../src/lib/authz/policy";
import { chargeInvoiceAutopay, recordProcessorFee } from "../src/lib/billing/autopay";
import { createProduct, setProductTaxable } from "../src/lib/billing/catalog";
import { startCheckout } from "../src/lib/billing/checkout";
import { createManualInvoice, invoiceMoney } from "../src/lib/billing/invoices";
import { createMembership } from "../src/lib/billing/memberships";
import { setMembershipAutopay, startMethodSetup } from "../src/lib/billing/payment-methods";
import { quickSale } from "../src/lib/billing/pos";
import { requestRefund } from "../src/lib/billing/refunds";
import { generateRenewals } from "../src/lib/billing/renewals";
import { salesTaxSettings, saveSalesTax } from "../src/lib/billing/sales-tax";
import { startProviderSubscription } from "../src/lib/billing/subscriptions";
import { cancelReaderPayment, listReaders, startReaderPayment, terminalSettings } from "../src/lib/billing/terminal";
import { getSavedMethodProvider } from "../src/lib/payments";
import { signStripePayload, stripeAdapter } from "../src/lib/payments/stripe";
import { STRIPE_API_VERSION, stripeKeyInfo, stripeRequest } from "../src/lib/payments/stripe-http";
import { addDaysYmd, todayLocal } from "../src/lib/time";

const BASE = process.env.SANDBOX_BASE_URL ?? process.env.APP_URL ?? "http://localhost:3169";
const TAG = "teamwork-hub-sandbox-check";
const STATE_FILE = process.env.SANDBOX_STATE ?? path.join(os.tmpdir(), "teamwork-stripe-sandbox-state.json");
type Obj = Record<string, unknown>;
type State = { startedAt: number; created: Record<string, string[]>; delivered: string[]; results: { step: string; check: string; pass: boolean; how: string; detail: string }[]; data: Record<string, string> };
const state: State = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : { startedAt: Math.floor(Date.now() / 1000) - 60, created: {}, delivered: [], results: [], data: {} };
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
const T = todayLocal();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const money = (n: number) => `$${(n / 100).toFixed(2)}`;

function created(type: string, id: string | null | undefined) {
  if (!id) return;
  const list = (state.created[type] ??= []);
  if (!list.includes(id)) list.push(id);
  save();
}
function check(step: string, name: string, pass: boolean, how: string, detail = "") {
  state.results = state.results.filter((r) => !(r.step === step && r.check === name));
  state.results.push({ step, check: name, pass, how, detail });
  save();
  console.log(`  ${pass ? "PASS" : "FAIL"}  [${step}] ${name}${detail ? `: ${detail}` : ""}`);
}

const S = stripeRequest;
/** Tag an object the hub created, where the API allows metadata on it. */
async function tag(type: string, objPath: string, id: string | null | undefined) {
  if (!id) return;
  created(type, id);
  await S("POST", `${objPath}/${id}`, { "metadata[created_by]": TAG }).catch((e) => console.log(`  (could not tag ${type} ${id}: ${(e as Error).message.slice(0, 90)})`));
}

async function viewer(email: string): Promise<Viewer> {
  const [u] = await db.select().from(users).where(eq(users.email, email));
  if (!u) throw new Error(`demo user ${email} not found: run pnpm db:fresh first`);
  return { userId: u.id, orgId: u.orgId, role: u.role, personId: u.personId, displayName: u.displayName, mfaVerified: true };
}
async function payerOf(v: Viewer): Promise<typeof payerAccounts.$inferSelect> {
  const r = await db.execute(sql`select pa.id from payer_accounts pa join households h on h.id = pa.household_id join household_members hm on hm.household_id = h.id where hm.person_id = ${v.personId} and pa.org_id = ${v.orgId} limit 1`);
  const id = (r.rows[0] as { id?: string } | undefined)?.id;
  if (!id) throw new Error(`no payer account for ${v.displayName}`);
  const [p] = await db.select().from(payerAccounts).where(eq(payerAccounts.id, id));
  return p;
}

// --- events: read the real ones from Stripe, hand them to the running build ------------------------------

async function recentEvents(): Promise<Obj[]> {
  const out: Obj[] = [];
  let after: string | undefined;
  for (let page = 0; page < 5; page++) {
    const list = await S("GET", "/v1/events", { limit: 100, "created[gte]": state.startedAt, starting_after: after });
    const data = (list.data ?? []) as Obj[];
    out.push(...data);
    if (!list.has_more || !data.length) break;
    after = String(data[data.length - 1].id);
  }
  return out.reverse(); // oldest first
}
async function post(body: string, signedBody = body) {
  const res = await fetch(`${BASE}/api/webhooks/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": signStripePayload(process.env.STRIPE_WEBHOOK_SECRET!, signedBody) }, body });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Obj };
}
/**
 * Deliver every not yet delivered real event that mentions one of `ids`. Waits until all of `need`
 * (event types) have shown up, because Stripe writes some events a few seconds after the API call returns.
 */
async function deliver(ids: (string | null | undefined)[], need: string[] = [], waitMs = 40_000) {
  const wanted = ids.filter((x): x is string => !!x);
  const seen: { type: string; id: string; status: number; outcome: string; detail: string; event: Obj }[] = [];
  const until = Date.now() + waitMs;
  for (;;) {
    for (const ev of await recentEvents()) {
      const id = String(ev.id);
      if (state.delivered.includes(id)) continue;
      const text = JSON.stringify((ev.data as Obj).object);
      if (!wanted.some((w) => text.includes(w))) continue;
      const r = await post(JSON.stringify(ev));
      state.delivered.push(id);
      save();
      seen.push({ type: String(ev.type), id, status: r.status, outcome: String(r.json.outcome ?? r.json.error ?? ""), detail: String(r.json.detail ?? ""), event: ev });
      console.log(`    event ${String(ev.type).padEnd(38)} -> ${r.status} ${r.json.outcome ?? r.json.error ?? ""} ${r.json.detail ? `(${String(r.json.detail).slice(0, 90)})` : ""}`);
    }
    if (need.every((t) => seen.some((s) => s.type === t)) || Date.now() > until) break;
    await sleep(2500);
  }
  const missing = need.filter((t) => !seen.some((s) => s.type === t));
  if (missing.length) console.log(`    (never saw: ${missing.join(", ")})`);
  return seen;
}

// --- hosted Checkout, driven with a headless browser -----------------------------------------------------

const CARD = { visa: "4242424242424242" };
/** The payment form lives in a js.stripe.com frame: the one that holds the submit button. */
async function paymentFrame(page: import("@playwright/test").Page) {
  for (let i = 0; i < 40; i++) {
    for (const f of page.frames()) if (await f.locator('[data-testid="payment-form-submit-button"]').count().catch(() => 0)) return f;
    await page.waitForTimeout(1000);
  }
  throw new Error("the payment form did not load");
}
async function payHosted(url: string, o: { kind: "payment" | "setup" | "subscription"; shot?: string }): Promise<{ ok: boolean; note: string }> {
  if (state.data.hostedBlocked) return { ok: false, note: `not tried again: ${state.data.hostedBlocked}` };
  const { chromium } = await import("@playwright/test");
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined, proxy: proxy ? { server: proxy, bypass: "localhost,127.0.0.1" } : undefined });
  let page: import("@playwright/test").Page | null = null;
  try {
    page = await (await browser.newContext({ ignoreHTTPSErrors: !!proxy })).newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const form = await paymentFrame(page);
    const number = form.locator("#payment-numberInput");
    // With more than one method on offer the card fields sit behind a "Card" choice.
    if (!(await number.isVisible().catch(() => false))) await form.getByText("Card", { exact: true }).first().click({ timeout: 15_000 });
    await number.waitFor({ state: "visible", timeout: 30_000 });
    await number.fill(CARD.visa);
    await form.locator("#payment-expiryInput").fill("12 / 34");
    await form.locator("#payment-cvcInput").fill("123");
    const name = form.locator("#payment-nameInput");
    if ((await name.count()) && (await name.isVisible().catch(() => false))) await name.fill("Sample Payer");
    const zip = form.locator("#payment-postalCodeInput");
    if ((await zip.count()) && (await zip.isVisible().catch(() => false))) await zip.fill("47401");
    // Never let the test card be remembered by Link.
    const link = form.locator("#payment-linkOptInInput");
    if ((await link.count()) && (await link.isChecked().catch(() => false))) await link.uncheck({ force: true }).catch(() => undefined);
    if (o.shot) await page.screenshot({ path: o.shot, fullPage: true }).catch(() => undefined);
    await form.locator('[data-testid="payment-form-submit-button"]').click();
    await page.waitForURL((u) => u.origin === new URL(BASE).origin, { timeout: 30_000 });
    return { ok: true, note: `hosted ${o.kind} page completed in a headless browser with test card 4242` };
  } catch (e) {
    // Stripe's hosted page can ask an automated browser for a CAPTCHA. That is not worked around.
    let captcha = false;
    for (const f of page?.frames() ?? []) if (f.url().includes("hcaptcha") && /verify|try again/i.test(await f.locator("body").innerText().catch(() => ""))) captcha = true;
    if (captcha) {
      state.data.hostedBlocked = "Stripe's hosted page asked the headless browser for a CAPTCHA after the test card was submitted";
      save();
      if (page && process.env.SANDBOX_SHOTS) await page.screenshot({ path: path.join(process.env.SANDBOX_SHOTS, `hosted-${o.kind}-captcha.png`), fullPage: true }).catch(() => undefined);
      return { ok: false, note: `page loaded and the test card was entered, but ${state.data.hostedBlocked}; payment not completed` };
    }
    if (page && process.env.SANDBOX_SHOTS) await page.screenshot({ path: path.join(process.env.SANDBOX_SHOTS, `hosted-${o.kind}-failed.png`), fullPage: true }).catch(() => undefined);
    return { ok: false, note: `hosted page could not be completed: ${(e as Error).message.split("\n")[0].slice(0, 160)}` };
  } finally {
    await browser.close();
  }
}

// --- steps -------------------------------------------------------------------------------------------------

async function guard() {
  if (process.env.APP_MODE === "production") throw new Error("Refusing to run with APP_MODE=production.");
  const key = stripeKeyInfo();
  if (!key || key.mode !== "test") throw new Error("STRIPE_SECRET_KEY must be a test key (sk_test_… or rk_test_…).");
  if (!process.env.STRIPE_WEBHOOK_SECRET) throw new Error("STRIPE_WEBHOOK_SECRET must be set (a local value is fine; the build under test must use the same one).");
  const bal = await S("GET", "/v1/balance");
  if (bal.livemode !== false) throw new Error("STOP: Stripe answered livemode=true. Nothing was created.");
  const health = await fetch(`${BASE}/login`).then((r) => r.status).catch(() => 0);
  if (health !== 200) throw new Error(`The hub is not answering at ${BASE} (start the production build first).`);
  console.log(`Stripe test mode confirmed (livemode=false), API version ${STRIPE_API_VERSION}; hub at ${BASE}`);
}

const shot = (name: string) => (process.env.SANDBOX_SHOTS ? path.join(process.env.SANDBOX_SHOTS, name) : undefined);
const API_FALLBACK = "the hosted page could not be completed here, so this part used the API directly (see the note in the docs)";

/** a. Hosted Checkout payment of an invoice. */
async function stepA() {
  console.log("a. Checkout payment of an invoice");
  const rod = await viewer("rod.demo@teamwork-hub.test");
  const alex = await viewer("alex.parker@example.test");
  const payer = await payerOf(alex);
  const { invoice } = await db.transaction((tx) => createManualInvoice(tx, rod, { payerAccountId: payer.id, lines: [{ description: "Sample: sandbox check, single session", unitAmountMinor: 3100 }] }));
  const out = await startCheckout(db, alex, { invoiceId: invoice.id, provider: "stripe", appUrl: BASE });
  if (!out.ok) return check("a", "Checkout session created by the hub", false, "hub startCheckout", out.error);
  const [attempt] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, out.attemptId));
  await tag("checkout.session", "/v1/checkout/sessions", attempt.providerRef);
  const session = await S("GET", `/v1/checkout/sessions/${attempt.providerRef}`);
  check("a", "Checkout session created by the hub", session.amount_total === invoice.totalMinor && session.mode === "payment" && (session.metadata as Obj)?.attempt_id === attempt.id, "real POST /v1/checkout/sessions at the pinned version", `${money(invoice.totalMinor)} for ${invoice.number}; payer ${session.customer ? "by existing customer" : "by email"}; methods offered come from the dashboard (${(session.payment_method_types as string[]).join(", ")})`);
  const paid = await payHosted(out.checkoutUrl, { kind: "payment", shot: shot("hosted-checkout.png") });
  check("a", "Hosted page paid with a test card", paid.ok, "headless browser on checkout.stripe.com", paid.note);
  if (paid.ok) {
    const after = await S("GET", `/v1/checkout/sessions/${attempt.providerRef}`);
    const pi = String(after.payment_intent);
    await tag("payment_intent", "/v1/payment_intents", pi);
    const evs = await deliver([attempt.providerRef, pi], ["checkout.session.completed", "payment_intent.succeeded", "charge.updated"]);
    const [inv] = await db.select().from(invoices).where(eq(invoices.id, invoice.id));
    const charges = await db.select().from(transactions).where(and(eq(transactions.invoiceId, invoice.id), eq(transactions.kind, "charge")));
    check("a", "Invoice paid exactly once from checkout.session.completed", inv.status === "paid" && charges.length === 1 && charges[0].providerTxnId === pi && charges[0].amountMinor === invoice.totalMinor, "real events re-posted to the build, locally signed", `${inv.number} ${inv.status}; 1 charge ${pi}; payment_intent.succeeded was ${evs.find((e) => e.type === "payment_intent.succeeded")?.outcome ?? "not seen"} (hosted payments settle from the session event)`);
    const fee = await recordProcessorFee(db, { orgId: rod.orgId, providerTxnId: pi });
    check("a", "Processor fee recorded for the Checkout payment", fee.recorded === true, "hub recordProcessorFee against the real payment", `fee ${money(Number(fee.feeMinor ?? 0))}`);
    state.data.refundPi = pi;
    state.data.sampleEvent = evs.find((e) => e.type === "checkout.session.completed")?.id ?? "";
    save();
    return;
  }
  // The paid path could not be driven. What can still be proven with real events: an expired session.
  check("a", "Invoice paid exactly once from checkout.session.completed", false, "not exercised", "needs a person to pay the hosted page once in test mode; this path stays covered by signed fixtures only");
  await S("POST", `/v1/checkout/sessions/${attempt.providerRef}/expire`, {});
  const evs = await deliver([attempt.providerRef], ["checkout.session.expired"]);
  const [a2] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id));
  const [inv] = await db.select().from(invoices).where(eq(invoices.id, invoice.id));
  check("a", "Expired Checkout session: attempt expires, bill stays open", a2.status === "expired" && inv.status === "open" && evs.some((e) => e.type === "checkout.session.expired" && e.outcome === "processed"), "session expired through the API, real checkout.session.expired event re-posted", `attempt ${a2.status}; ${inv.number} ${inv.status}`);
}

/** A membership bill with autopay on (fictional family), issued by the renewal job's own function. */
async function autopayBill(rod: Viewer, payerId: string, offset: number) {
  const [b] = await db.select().from(payerBeneficiaries).where(eq(payerBeneficiaries.payerAccountId, payerId));
  let [ver] = await db.select({ v: productVersions }).from(productVersions).innerJoin(products, eq(products.id, productVersions.productId)).where(and(eq(products.orgId, rod.orgId), eq(products.name, "Sample: sandbox autopay plan")));
  if (!ver) {
    const p = await db.transaction((tx) => createProduct(tx, rod, { name: "Sample: sandbox autopay plan", kind: "recurring_membership", isDemo: true, version: { priceMinor: 4500, interval: "month", unlimited: true, effectiveFrom: "2020-01-01" } }));
    ver = { v: p.version };
  }
  const start = addDaysYmd(T, offset);
  await db.update(memberships).set({ status: "cancelled", autopay: false }).where(and(eq(memberships.athleteId, b.athleteId), eq(memberships.orgId, rod.orgId)));
  const { membership } = await db.transaction((tx) => createMembership(tx, rod, { athleteId: b.athleteId, payerAccountId: payerId, productVersionId: ver.v.id, startDate: start, billingAnchorDay: Number(start.slice(8, 10)), today: T, isDemo: true }));
  await db.transaction((tx) => setMembershipAutopay(tx, rod, { membershipId: membership.id, autopay: true }));
  await db.transaction((tx) => generateRenewals(tx, rod.orgId, start));
  const [inv] = await db.select().from(invoices).where(eq(invoices.membershipId, membership.id)).orderBy(desc(invoices.createdAt));
  if (!inv) throw new Error("the renewal job did not issue a bill for the sandbox membership");
  return { inv, membership };
}

/** b. Save a card in setup mode, then off-session autopay: success, decline, authentication required. c. Idempotency replay. */
async function stepB() {
  console.log("b. Save a card (setup mode) and charge it off-session");
  const rod = await viewer("rod.demo@teamwork-hub.test");
  const chris = await viewer("chris.parker@example.test");
  const payer = await payerOf(chris);
  await db.update(paymentMethods).set({ status: "removed", isDefault: false }).where(eq(paymentMethods.payerAccountId, payer.id));
  const setup = await startMethodSetup(db, chris, { payerAccountId: payer.id, type: "card", evidence: { ip: null, userAgent: "stripe-sandbox-check" }, appUrl: BASE, makeDefault: true });
  if (!setup.ok) return check("b", "Setup-mode Checkout session created by the hub", false, "hub startMethodSetup", setup.error);
  const [p2] = await db.select().from(payerAccounts).where(eq(payerAccounts.id, payer.id));
  const customer = p2.providerRefs?.stripeCustomerId ?? null;
  await tag("customer", "/v1/customers", customer);
  const r = await db.execute(sql`select provider_session_id from payment_method_setups where id = ${setup.setupId}`);
  const sessionId = String((r.rows[0] as { provider_session_id: string }).provider_session_id);
  await tag("checkout.session", "/v1/checkout/sessions", sessionId);
  const sess0 = await S("GET", `/v1/checkout/sessions/${sessionId}`);
  check("b", "Setup-mode Checkout session created by the hub", !!customer && sess0.mode === "setup" && sess0.customer === customer && JSON.stringify(sess0.payment_method_types) === '["card"]', "real POST /v1/customers and /v1/checkout/sessions (mode=setup, currency, allowed_payment_method_types=card)", `session on ${customer}, card only`);
  const done = await payHosted(setup.checkoutUrl, { kind: "setup", shot: shot("hosted-setup.png") });
  check("b", "Card saved on the hosted setup page", done.ok, "headless browser on checkout.stripe.com", done.note);
  let setupIntent: string;
  if (done.ok) {
    const sess = await S("GET", `/v1/checkout/sessions/${sessionId}`);
    setupIntent = String(sess.setup_intent);
    await deliver([sessionId, setupIntent], ["checkout.session.completed", "setup_intent.succeeded", "payment_method.attached"]);
  } else {
    // Same result by another road: a SetupIntent for the hub's customer, carrying the hub's setup id, confirmed with Stripe's test card.
    const si = await S("POST", "/v1/setup_intents", { customer: customer!, payment_method: "pm_card_visa", confirm: "true", usage: "off_session", "allowed_payment_method_types[0]": "card", "metadata[setup_id]": setup.setupId, "metadata[created_by]": TAG });
    setupIntent = String(si.id);
    await deliver([setupIntent, String(si.payment_method)], ["setup_intent.succeeded", "payment_method.attached"]);
  }
  created("setup_intent", setupIntent);
  const [method] = await db.select().from(paymentMethods).where(and(eq(paymentMethods.payerAccountId, payer.id), eq(paymentMethods.status, "active")));
  check("b", "Saved card becomes active in the hub from verified events", !!method && method.last4 === "4242" && method.type === "card" && method.isDefault, done.ok ? "real setup events from the hosted page" : `real setup_intent.succeeded and payment_method.attached events; ${API_FALLBACK}: SetupIntent confirmed with pm_card_visa`, method ? `${method.brand} ending ${method.last4}, default, no card number stored` : "no active method");
  if (!method) return;
  created("payment_method", method.providerMethodId);
  state.data.customer = customer!;
  state.data.pm = method.providerMethodId;
  save();

  // Success, with an idempotency replay before any event is delivered (step c).
  const ok = await autopayBill(rod, payer.id, 20);
  const res = await chargeInvoiceAutopay(db, { orgId: rod.orgId, invoiceId: ok.inv.id, attemptNumber: 1 });
  let [att] = await db.select().from(paymentAttempts).where(and(eq(paymentAttempts.invoiceId, ok.inv.id), eq(paymentAttempts.origin, "autopay")));
  await tag("payment_intent", "/v1/payment_intents", att.providerRef);
  const adapter = getSavedMethodProvider();
  const replay = await adapter.chargeSavedMethod({ attemptId: att.id, invoiceId: ok.inv.id, invoiceNumber: ok.inv.number, amountMinor: att.amountMinor, currency: att.currency, providerCustomerId: customer!, providerMethodId: method.providerMethodId, methodType: "card", mandateRef: null, idempotencyKey: att.idempotencyKey });
  const found = await adapter.findCharge({ providerCustomerId: customer!, attemptId: att.id });
  const mineAt = async () => (((await S("GET", "/v1/payment_intents", { customer: customer!, limit: 100 })).data ?? []) as Obj[]).filter((p) => (p.metadata as Obj)?.attempt_id === att.id).length;
  check("c", "Same idempotency key replayed: one PaymentIntent", replay.providerRef === att.providerRef && (await mineAt()) === 1 && found?.providerRef === att.providerRef, "second real POST /v1/payment_intents with the attempt's key, then a list by customer", `key autopay:<invoice>:1 returned the same PaymentIntent both times; lookup by attempt id finds that one`);
  // The "Stripe did not answer" path against the real account: forget the reference, ask again.
  await db.update(paymentAttempts).set({ providerRef: null, failureCode: "outcome_unknown" }).where(eq(paymentAttempts.id, att.id));
  const resumed = await chargeInvoiceAutopay(db, { orgId: rod.orgId, invoiceId: ok.inv.id, attemptNumber: 1, resumeCount: 1 });
  const [att2] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, att.id));
  check("c", "An unanswered charge that is asked again finds the existing payment", resumed.charged === true && att2.providerRef === att.providerRef && (await mineAt()) === 1, "attempt set back to outcome_unknown locally, then the hub's resume against the real account", "still exactly one PaymentIntent for the attempt");
  const evs = await deliver([att.providerRef], ["payment_intent.succeeded", "charge.updated"]);
  let [inv] = await db.select().from(invoices).where(eq(invoices.id, ok.inv.id));
  [att] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, att.id));
  const charges = await db.select().from(transactions).where(and(eq(transactions.invoiceId, ok.inv.id), eq(transactions.kind, "charge")));
  check("b", "Off-session autopay success (saved test Visa)", res.charged === true && inv.status === "paid" && att.status === "succeeded" && charges.length === 1, "hub chargeInvoiceAutopay (allowed_payment_method_types=card, off_session), then the real payment_intent.succeeded event", `${inv.number} paid ${money(att.amountMinor)} once`);
  const fee = await recordProcessorFee(db, { orgId: rod.orgId, providerTxnId: att.providerRef! });
  const bt = await S("GET", `/v1/payment_intents/${att.providerRef}`, { "expand[0]": "latest_charge.balance_transaction" });
  const realFee = (((bt.latest_charge as Obj)?.balance_transaction as Obj) ?? {}).fee;
  check("b", "Processor fee recorded from the balance transaction", fee.recorded === true && fee.feeMinor === realFee, "hub recordProcessorFee (the fee job's function) against the real payment", `fee ${money(Number(fee.feeMinor ?? 0))} on ${money(att.amountMinor)}; charge.updated fee hint: ${evs.find((e) => e.type === "charge.updated")?.outcome ?? "not seen"}`);
  state.data.refundPi ||= att.providerRef!;
  state.data.sampleEvent ||= evs.find((e) => e.type === "payment_intent.succeeded")?.id ?? "";
  state.data.samplePi = att.providerRef!;
  save();

  // Decline and authentication required: Stripe's test payment methods stand in for the saved card.
  for (const [pm, label, want] of [["pm_card_chargeDeclined", "decline", "declined"], ["pm_card_authenticationRequired", "authentication required", "requires_action"]] as const) {
    const bill = await autopayBill(rod, payer.id, label === "decline" ? 24 : 28);
    await db.update(paymentMethods).set({ providerMethodId: pm }).where(eq(paymentMethods.id, method.id));
    let out;
    try {
      out = await chargeInvoiceAutopay(db, { orgId: rod.orgId, invoiceId: bill.inv.id, attemptNumber: 1 });
    } finally {
      await db.update(paymentMethods).set({ providerMethodId: method.providerMethodId }).where(eq(paymentMethods.id, method.id));
    }
    const [a] = await db.select().from(paymentAttempts).where(and(eq(paymentAttempts.invoiceId, bill.inv.id), eq(paymentAttempts.origin, "autopay")));
    if (a.providerRef) await tag("payment_intent", "/v1/payment_intents", a.providerRef);
    const fevs = a.providerRef ? await deliver([a.providerRef], ["payment_intent.payment_failed"], 25_000) : [];
    [inv] = await db.select().from(invoices).where(eq(invoices.id, bill.inv.id));
    const retry = await db.select().from(jobs).where(eq(jobs.dedupeKey, `billing.autopay_charge:${bill.inv.id}:2`));
    const told = await db.select().from(tasks).where(eq(tasks.dedupeKey, `billing:autopay-fail:${a.id}`));
    check("b", `Off-session autopay ${label} (${pm})`, out.charged === true && out.status === want && a.status === "failed" && inv.status === "open" && told.length === 1, "hub chargeInvoiceAutopay with Stripe's test payment method in place of the saved card, then the real failure event", `Stripe answered ${a.failureCode}; attempt failed; bill stays open; one staff task; ${retry.length ? "automatic retry scheduled" : "no automatic retry"}; payment_intent.payment_failed: ${fevs.find((e) => e.type === "payment_intent.payment_failed")?.outcome ?? "not seen"}`);
  }
}

/** d. Partial and full refund of a real card payment. */
async function stepD() {
  console.log("d. Partial and full refund");
  const rod = await viewer("rod.demo@teamwork-hub.test");
  const pi = state.data.refundPi;
  if (!pi) return check("d", "Partial refund", false, "", "no settled card payment yet: run step b (or a) first");
  const [charge] = await db.select().from(transactions).where(and(eq(transactions.providerTxnId, pi), eq(transactions.kind, "charge")));
  const r1 = await requestRefund(db, rod, { transactionId: charge.id, amountMinor: 1000, reason: "Sample: sandbox partial refund" });
  const [row1] = await db.select().from(refunds).where(eq(refunds.id, r1.refundId));
  await tag("refund", "/v1/refunds", row1.providerRefundId);
  await deliver([pi], ["charge.refunded"]);
  let m = await invoiceMoney(db, charge.invoiceId!);
  const [after1] = await db.select().from(refunds).where(eq(refunds.id, r1.refundId));
  check("d", "Partial refund", r1.status === "pending" && after1.status === "succeeded" && m.refundedMinor === 1000, "hub requestRefund, then the real charge.refunded event", `${money(1000)} of ${money(charge.amountMinor)} recorded once`);
  const rest = charge.amountMinor - 1000;
  const r2 = await requestRefund(db, rod, { transactionId: charge.id, amountMinor: rest, reason: "Sample: sandbox refund of the rest" });
  const [row2] = await db.select().from(refunds).where(eq(refunds.id, r2.refundId));
  await tag("refund", "/v1/refunds", row2.providerRefundId);
  const evs = await deliver([pi], ["charge.refunded"]);
  m = await invoiceMoney(db, charge.invoiceId!);
  const [after2] = await db.select().from(refunds).where(eq(refunds.id, r2.refundId));
  const over = await requestRefund(db, rod, { transactionId: charge.id, amountMinor: 100, reason: "Sample: more than was paid" }).then(() => "accepted", (e) => (e as Error).message);
  check("d", "Full refund (rest of the payment)", after2.status === "succeeded" && m.refundedMinor === charge.amountMinor && over !== "accepted", "hub requestRefund, then the real cumulative charge.refunded event", `total refunded ${money(m.refundedMinor)}; refund.* events seen: ${[...new Set(evs.filter((e) => e.type.startsWith("refund.")).map((e) => `${e.type} (${e.outcome})`))].join(", ") || "none"}; a further refund is refused`);
  // The refund the hub looks up when a request got no answer.
  const found = await stripeAdapter.findRefund!({ providerTxnId: pi, refundId: r2.refundId });
  check("d", "An unanswered refund can be found again by the hub's refund id", found?.providerRefundId === row2.providerRefundId, "hub findRefund (GET /v1/refunds by payment, matched on metadata)", "found");
}

/** e. A Stripe subscription for a membership; invoice.paid must store the real PaymentIntent. */
async function stepE() {
  console.log("e. Subscription invoice payments");
  const rod = await viewer("rod.demo@teamwork-hub.test");
  const chris = await viewer("chris.parker@example.test");
  const payer = await payerOf(chris);
  const [b] = await db.select().from(payerBeneficiaries).where(eq(payerBeneficiaries.payerAccountId, payer.id));
  const p = await db.transaction((tx) => createProduct(tx, rod, { name: `Sample: sandbox subscription plan ${Date.now()}`, kind: "recurring_membership", isDemo: true, version: { priceMinor: 3900, interval: "month", unlimited: true, effectiveFrom: "2020-01-01" } }));
  await db.update(memberships).set({ status: "cancelled", autopay: false }).where(and(eq(memberships.athleteId, b.athleteId), eq(memberships.orgId, rod.orgId)));
  const { membership } = await db.transaction((tx) => createMembership(tx, rod, { athleteId: b.athleteId, payerAccountId: payer.id, productVersionId: p.version.id, startDate: T, billingAnchorDay: Number(T.slice(8, 10)), today: T, isDemo: true }));
  // Hand the next bill to Stripe as of today, so the first provider invoice is a real charge instead of a $0 one.
  await db.update(memberships).set({ nextBillDate: T, status: "active" }).where(eq(memberships.id, membership.id));
  const start = await startProviderSubscription(db, rod, { membershipId: membership.id, provider: "stripe", appUrl: BASE, today: T });
  if (!start.ok) return check("e", "Subscription Checkout session created by the hub", false, "hub startProviderSubscription", start.error);
  const sessionId = (start.approvalUrl.match(/cs_test_[A-Za-z0-9]+/) ?? [""])[0];
  const session = await S("GET", `/v1/checkout/sessions/${sessionId}`, { "expand[0]": "line_items" });
  await tag("checkout.session", "/v1/checkout/sessions", sessionId);
  const price = ((((session.line_items as Obj)?.data as Obj[]) ?? [])[0]?.price ?? {}) as Obj;
  await tag("price", "/v1/prices", String(price.id ?? ""));
  await tag("product", "/v1/products", String(price.product ?? ""));
  const meta = (session.metadata ?? {}) as Obj;
  check("e", "Subscription Checkout session created by the hub", session.mode === "subscription" && price.unit_amount != null && session.customer === (payer.providerRefs?.stripeCustomerId ?? state.data.customer), "real GET/POST /v1/prices and POST /v1/checkout/sessions (mode=subscription)", `price ${money(Number(price.unit_amount))}/month on the payer's existing customer`);
  const done = await payHosted(start.approvalUrl, { kind: "subscription" });
  check("e", "Hosted subscription page completed with a test card", done.ok, "headless browser on checkout.stripe.com", done.note);
  let subId: string;
  if (done.ok) {
    subId = String((await S("GET", `/v1/checkout/sessions/${sessionId}`)).subscription);
  } else {
    // What Checkout would have created: a subscription on the same price and customer carrying the hub's membership and request ids.
    const sub = await S("POST", "/v1/subscriptions", { customer: String(session.customer), "items[0][price]": String(price.id), default_payment_method: state.data.pm, off_session: "true", "metadata[membership_id]": String(meta.membership_id), "metadata[request_id]": String(meta.request_id), "metadata[created_by]": TAG });
    subId = String(sub.id);
  }
  await tag("subscription", "/v1/subscriptions", subId);
  const sub = await S("GET", `/v1/subscriptions/${subId}`);
  const invoiceId = String(sub.latest_invoice);
  created("invoice", invoiceId);
  await deliver([subId, invoiceId, ...(done.ok ? [sessionId] : [])], ["customer.subscription.created", "invoice.paid"]);
  const pays = await S("GET", "/v1/invoice_payments", { invoice: invoiceId, status: "paid" });
  const realPi = String(((((pays.data ?? []) as Obj[])[0]?.payment ?? {}) as Obj).payment_intent ?? "");
  created("payment_intent", realPi);
  const [m] = await db.select().from(memberships).where(eq(memberships.id, membership.id));
  const [txn] = await db.select().from(transactions).where(and(eq(transactions.provider, "stripe"), eq(transactions.kind, "charge"), sql`${transactions.notes} like ${`%invoice:${invoiceId}`}`));
  const how = done.ok ? "real events from the hosted page" : `${API_FALLBACK}: subscription created on the hub's price and customer with the hub's ids`;
  check("e", "invoice.paid stores the real PaymentIntent, not the invoice id", !!txn && txn.providerTxnId === realPi && realPi.startsWith("pi_") && m.billingProvider === "stripe" && m.providerSubscriptionId === subId, `real invoice.paid event; the build resolved the payment with GET /v1/invoice_payments; ${how}`, txn ? `stored reference is the PaymentIntent (pi_…), invoice id only in the note; membership linked to the subscription` : "no charge recorded");
  if (txn) {
    const r = await requestRefund(db, rod, { transactionId: txn.id, amountMinor: 500, reason: "Sample: sandbox refund of a subscription payment" });
    const [row] = await db.select().from(refunds).where(eq(refunds.id, r.refundId));
    await tag("refund", "/v1/refunds", row.providerRefundId);
    await deliver([realPi], ["charge.refunded"]);
    const [done2] = await db.select().from(refunds).where(eq(refunds.id, r.refundId));
    check("e", "A subscription payment can be refunded and the refund event matches", done2.status === "succeeded", "hub requestRefund against the stored PaymentIntent, then the real charge.refunded event", `${money(500)} refunded`);
  }
  // Stop the test subscription so it does not keep renewing in the sandbox.
  await S("POST", `/v1/subscriptions/${subId}`, { cancel_at_period_end: "true" }).catch(() => undefined);
  const key = process.env.STRIPE_SECRET_KEY;
  await fetch(`https://api.stripe.com/v1/subscriptions/${subId}`, { method: "DELETE", headers: { Authorization: `Bearer ${key}`, "Stripe-Version": STRIPE_API_VERSION } }).catch(() => undefined);
  const end = await S("GET", `/v1/subscriptions/${subId}`);
  const cevs = await deliver([subId], ["customer.subscription.deleted"], 20_000);
  const [m2] = await db.select().from(memberships).where(eq(memberships.id, membership.id));
  check("e", "Cancelled subscription is reflected from customer.subscription.deleted", end.status === "canceled" && cevs.some((e) => e.type === "customer.subscription.deleted" && e.outcome === "processed"), "subscription cancelled through the API, real event re-posted", `Stripe: ${end.status}; membership billing is now ${m2.billingProvider}`);
}

/** f. A taxable retail sale: the card is asked for subtotal + tax exactly as the hub computed. Stripe Tax is not used. */
async function stepF() {
  console.log("f. Sales tax on a card payment");
  const erin = await viewer("erin.demo@teamwork-hub.test");
  const rod = await viewer("rod.demo@teamwork-hub.test");
  const tax = await salesTaxSettings(db, rod.orgId);
  if (tax.rateBps === 0) await db.transaction((tx) => saveSalesTax(tx, rod, { rateBps: 700 }));
  const [bottle] = await db.select().from(products).where(and(eq(products.orgId, rod.orgId), eq(products.sku, "SAMPLE-BTL")));
  await db.transaction((tx) => setProductTaxable(tx, rod, bottle.id, true));
  const { invoice } = await db.transaction((tx) => quickSale(tx, erin, { items: [{ productId: bottle.id, quantity: 3 }], payment: { kind: "invoice" }, today: T, isDemo: true }));
  const out = await startCheckout(db, erin, { invoiceId: invoice.id, provider: "stripe", appUrl: BASE });
  if (!out.ok) return check("f", "Taxable sale: Checkout asks for subtotal + tax", false, "hub startCheckout", out.error);
  const [attempt] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, out.attemptId));
  await tag("checkout.session", "/v1/checkout/sessions", attempt.providerRef);
  const session = await S("GET", `/v1/checkout/sessions/${attempt.providerRef}`);
  const stripeTax = Number(((session.total_details ?? {}) as Obj).amount_tax ?? 0);
  const auto = ((session.automatic_tax ?? {}) as Obj).enabled === true;
  const sums = invoice.taxMinor > 0 && invoice.totalMinor === invoice.subtotalMinor - invoice.discountMinor + invoice.taxMinor;
  check("f", "Taxable sale: Checkout asks for subtotal + tax", sums && session.amount_total === invoice.totalMinor && session.amount_subtotal === invoice.totalMinor && !auto && stripeTax === 0, "hub point-of-sale sale left as an open bill, real Checkout session read back", `${invoice.number}: subtotal ${money(invoice.subtotalMinor)} + tax ${money(invoice.taxMinor)} = ${money(invoice.totalMinor)}; session total ${money(Number(session.amount_total))}; Stripe automatic_tax off, Stripe tax ${money(stripeTax)}`);
  const paid = await payHosted(out.checkoutUrl, { kind: "payment" });
  if (!paid.ok) {
    await S("POST", `/v1/checkout/sessions/${attempt.providerRef}/expire`, {}).catch(() => undefined);
    await deliver([attempt.providerRef], ["checkout.session.expired"], 20_000);
    return check("f", "Taxable sale: the card is charged subtotal + tax", false, "not exercised on Checkout", `${paid.note}. The card-present check (terminal step) charges a taxable sale for real.`);
  }
  const pi = await S("GET", `/v1/payment_intents/${String((await S("GET", `/v1/checkout/sessions/${attempt.providerRef}`)).payment_intent)}`);
  await tag("payment_intent", "/v1/payment_intents", String(pi.id));
  await deliver([attempt.providerRef, String(pi.id)], ["checkout.session.completed"]);
  const [inv] = await db.select().from(invoices).where(eq(invoices.id, invoice.id));
  check("f", "Taxable sale: the card is charged subtotal + tax", pi.amount_received === invoice.totalMinor && inv.status === "paid", "hosted Checkout paid, amounts compared with the real PaymentIntent", `Stripe received ${money(Number(pi.amount_received))}`);
}

/** g. Signature, duplicates and the live/test mode check at the running build. */
async function stepG() {
  console.log("g. Signature and duplicates");
  const id = state.data.sampleEvent;
  const ev = id ? (await recentEvents()).find((e) => e.id === id) : null;
  if (!ev) return check("g", "Tampered body is refused", false, "", "no delivered event to reuse: run step b (or a) first");
  const body = JSON.stringify(ev);
  const before = await db.select({ n: sql<string>`count(*)::int` }).from(transactions);
  const tampered = await post(body.replace(/"amount(_total)?":\d+/, '"amount":1'), body);
  const [rej] = await db.select().from(webhookEvents).where(eq(webhookEvents.status, "rejected")).orderBy(desc(webhookEvents.receivedAt)).limit(1);
  check("g", "Tampered body is refused", tampered.status === 400 && !!rej && rej.signatureVerified === false, "a real event body changed after signing, POSTed to the build", `HTTP ${tampered.status}; stored as rejected: ${rej?.error}`);
  const dup = await post(body);
  const rows = await db.select().from(webhookEvents).where(eq(webhookEvents.providerEventId, id));
  check("g", "Duplicate event is recorded as a duplicate", dup.status === 200 && dup.json.outcome === "duplicate" && rows.length === 1, "the same real event POSTed again", `HTTP ${dup.status}, outcome ${dup.json.outcome}, one stored row`);
  const wrong = await post(JSON.stringify({ ...ev, id: `${id}_livecopy`, livemode: true }));
  const after = await db.select({ n: sql<string>`count(*)::int` }).from(transactions);
  check("g", "A correctly signed event marked livemode=true is rejected on a test deployment", wrong.status === 200 && wrong.json.outcome === "rejected" && String(before[0].n) === String(after[0].n), "copy of the real event with livemode flipped, locally signed", `outcome ${wrong.json.outcome}; no money rows changed`);
  const page = await fetch(`${BASE}/login`).then((r) => r.status);
  console.log(`    note: Stripe's own signing was not exercised. Events were signed with the local STRIPE_WEBHOOK_SECRET (hub still answering: ${page}).`);
}

/** Terminal: a simulated reader in test mode takes a card-present payment for a taxable point-of-sale bill. */
async function stepTerminal() {
  console.log("terminal. Server-driven card reader (simulated reader, test mode)");
  const rod = await viewer("rod.demo@teamwork-hub.test");
  const erin = await viewer("erin.demo@teamwork-hub.test");
  let settings = await terminalSettings(db, rod.orgId);
  if (!settings.readerIds.length) {
    // A SIMULATED reader needs a Location. Both exist only in test mode and are created only when the account has none.
    const existing = ((await S("GET", "/v1/terminal/readers", { device_type: "simulated_stripe_s700", limit: 1 })).data ?? []) as Obj[];
    let reader = existing[0];
    if (!reader) {
      const loc = await S("POST", "/v1/terminal/locations", { display_name: "Sandbox check (simulated reader)", "address[line1]": "100 Sample Street", "address[city]": "Bloomington", "address[state]": "IN", "address[postal_code]": "47401", "address[country]": "US", "metadata[created_by]": TAG });
      created("terminal.location", String(loc.id));
      reader = await S("POST", "/v1/terminal/readers", { registration_code: "simulated-s700", location: String(loc.id), label: "Sandbox simulated reader", "metadata[created_by]": TAG });
      created("terminal.reader", String(reader.id));
    }
    const { saveTerminalSettings } = await import("../src/lib/billing/terminal");
    await db.transaction((tx) => saveTerminalSettings(tx, rod, { locationId: String(reader.location), readerIds: [String(reader.id)] }));
    settings = await terminalSettings(db, rod.orgId);
  }
  const listed = await listReaders();
  const reader = listed.readers.find((r) => settings.readerIds.includes(r.id));
  check("terminal", "Readers are listed from the API and the chosen one is stored", !!reader, "real GET /v1/terminal/readers", reader ? `${reader.id} (${reader.deviceType}, ${reader.status})` : "chosen reader not in the account");
  if (!reader) return;
  if (!reader.simulated) return check("terminal", "Card-present payment on the reader", false, "", "the chosen reader is a physical device; this check only drives a simulated reader");

  const tax = await salesTaxSettings(db, rod.orgId);
  if (tax.rateBps === 0) await db.transaction((tx) => saveSalesTax(tx, rod, { rateBps: 700 }));
  const [bottle] = await db.select().from(products).where(and(eq(products.orgId, rod.orgId), eq(products.sku, "SAMPLE-BTL")));
  await db.transaction((tx) => setProductTaxable(tx, rod, bottle.id, true));
  const { invoice } = await db.transaction((tx) => quickSale(tx, erin, { items: [{ productId: bottle.id, quantity: 1 }], payment: { kind: "invoice" }, today: T, isDemo: true }));
  const started = await startReaderPayment(db, erin, { invoiceId: invoice.id, readerId: reader.id });
  if (!started.ok) return check("terminal", "Card-present payment on the reader", false, "hub startReaderPayment", started.error);
  const [att] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, started.attemptId));
  await tag("payment_intent", "/v1/payment_intents", att.providerRef);
  const again = await startReaderPayment(db, erin, { invoiceId: invoice.id, readerId: reader.id });
  const before = await db.select().from(invoices).where(eq(invoices.id, invoice.id));
  check("terminal", "Waiting for the reader: nothing is paid yet, a second start reuses the attempt", before[0].status === "open" && again.ok && again.attemptId === started.attemptId, "hub startReaderPayment twice (real PaymentIntent + process_payment_intent)", `${att.providerRef} for ${money(att.amountMinor)} sent to ${reader.id}`);
  await S("POST", `/v1/test_helpers/terminal/readers/${reader.id}/present_payment_method`, {});
  const evs = await deliver([att.providerRef], ["payment_intent.succeeded"]);
  const [inv] = await db.select().from(invoices).where(eq(invoices.id, invoice.id));
  const pi = await S("GET", `/v1/payment_intents/${att.providerRef}`);
  const [txn] = await db.select().from(transactions).where(and(eq(transactions.invoiceId, invoice.id), eq(transactions.kind, "charge")));
  check(
    "terminal",
    "Card-present payment on the reader settles the bill from payment_intent.succeeded only",
    inv.status === "paid" && pi.amount_received === invoice.totalMinor && invoice.taxMinor > 0 && txn?.methodType === "card_present" && evs.some((e) => e.type === "payment_intent.succeeded" && e.outcome === "processed"),
    "simulated reader: test_helpers present_payment_method, then the real payment_intent.succeeded event",
    `${inv.number}: subtotal ${money(invoice.subtotalMinor)} + tax ${money(invoice.taxMinor)} = ${money(invoice.totalMinor)}; reader charged ${money(Number(pi.amount_received))}; recorded as ${txn?.methodType}`,
  );
  // Cancel path: a second bill, sent to the reader and cancelled before a card is presented.
  const second = await db.transaction((tx) => quickSale(tx, erin, { items: [{ productId: bottle.id, quantity: 1 }], payment: { kind: "invoice" }, today: T, isDemo: true }));
  const s2 = await startReaderPayment(db, erin, { invoiceId: second.invoice.id, readerId: reader.id });
  if (!s2.ok) return check("terminal", "Cancel on the reader", false, "hub startReaderPayment", s2.error);
  const [a2] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, s2.attemptId));
  await tag("payment_intent", "/v1/payment_intents", a2.providerRef);
  const c = await cancelReaderPayment(db, erin, { attemptId: s2.attemptId });
  await deliver([a2.providerRef], ["payment_intent.canceled"]);
  const [a2b] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, s2.attemptId));
  const [inv2] = await db.select().from(invoices).where(eq(invoices.id, second.invoice.id));
  const pi2 = await S("GET", `/v1/payment_intents/${a2.providerRef}`);
  check("terminal", "Cancel on the reader", c.ok && pi2.status === "canceled" && inv2.status === "open" && ["cancelled", "failed"].includes(a2b.status), "hub cancelReaderPayment (cancel_action + PaymentIntent cancel), then the real payment_intent.canceled event", `PaymentIntent ${pi2.status}; attempt ${a2b.status}; bill still open`);
}

async function summary() {
  const [org] = await db.select({ name: organizations.name }).from(organizations).limit(1);
  console.log(`\nResults (${T}, organization "${org?.name}", API version ${STRIPE_API_VERSION})\n`);
  console.log("| Step | Check | Result | How it was exercised | Detail |\n|---|---|---|---|---|");
  for (const r of state.results) console.log(`| ${r.step} | ${r.check} | ${r.pass ? "pass" : "FAIL"} | ${r.how} | ${r.detail.replaceAll("|", "/")} |`);
  console.log("\nObjects created in the sandbox by this run:");
  for (const [k, v] of Object.entries(state.created)) console.log(`  ${k}: ${v.length}`);
  console.log(`\nEvents re-posted to the build: ${state.delivered.length}. State file: ${STATE_FILE}`);
}

const STEPS: Record<string, () => Promise<void>> = { a: stepA, b: stepB, d: stepD, e: stepE, f: stepF, g: stepG, terminal: stepTerminal };

async function main() {
  const args = process.argv.slice(2);
  const want = args.includes("all") || !args.length ? ["a", "b", "d", "e", "f", "g"] : args.filter((a) => a !== "summary");
  await guard();
  for (const s of want) {
    const fn = STEPS[s === "c" ? "b" : s];
    if (!fn) throw new Error(`unknown step ${s}`);
    try {
      await fn();
    } catch (e) {
      check(s, "step ran to the end", false, "", (e as Error).message.slice(0, 300));
    }
  }
  await summary();
  await getPool().end();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
