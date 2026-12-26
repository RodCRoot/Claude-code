/**
 * The Stripe HTTP client and what depends on its answers: pinned API version, timeouts, "refused" versus
 * "outcome not known", refunds that get no answer or fail later, the payer's existing Customer on hosted
 * Checkout, the live/test mode check on webhooks, and restricted keys.
 * Every provider call goes to a fake fetch; nothing here reaches Stripe.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { invoices, jobs, paymentAttempts, refunds, tasks, transactions, webhookEvents } from "@/db/schema";
import { startCheckout } from "@/lib/billing/checkout";
import { createManualInvoice, invoiceMoney } from "@/lib/billing/invoices";
import { REFUND_RESUME_JOB, requestRefund, resumeRefund } from "@/lib/billing/refunds";
import { recentRejectedWebhooks } from "@/lib/billing/webhooks";
import { outcomeUnknown, STRIPE_API_VERSION, StripeError, stripeExpectsLivemode, stripeKeyInfo, stripeRequest } from "@/lib/payments/stripe-http";
import { stripeAdapter } from "@/lib/payments/stripe";
import { TEST_WHSEC, chargeRefundedEvent, checkoutSessionEvent, evtId } from "./fixtures/payments/stripe";
import { giveCustomer, sendStripe } from "./billing-helpers";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

let ctx: Awaited<ReturnType<typeof seedOrg>>;
const db = () => testDb();
const MODE = process.env.APP_MODE;

beforeAll(async () => {
  ctx = await seedOrg();
});
beforeEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = TEST_WHSEC;
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture_not_real";
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env.APP_MODE = MODE;
});
afterAll(async () => {
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_SECRET_KEY;
  await closeTestDb();
});

type Call = { method: string; path: string; params: URLSearchParams; headers: Headers; signal: AbortSignal | null };
type Answer = { status: number; body: Record<string, unknown> } | "no_answer";
function fakeStripe(answer: (c: Call) => Answer) {
  const calls: Call[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const c: Call = { method, path: url.pathname, params: new URLSearchParams(method === "POST" ? String(init?.body ?? "") : url.search), headers: new Headers(init?.headers), signal: init?.signal ?? null };
    calls.push(c);
    const a = answer(c);
    if (a === "no_answer") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

/** A bill paid by a verified Stripe card payment (`pi`), ready to be refunded. */
async function paidByStripe(amount = 25000) {
  const rod = await viewerFor(ctx, "rod");
  const { invoice } = await db().transaction((tx) => createManualInvoice(tx, rod, { payerAccountId: ctx.payers.parker, lines: [{ description: "Sample training block", unitAmountMinor: amount }] }));
  const id = randomUUID();
  await db().insert(paymentAttempts).values({ id, orgId: ctx.orgId, invoiceId: invoice.id, provider: "stripe", providerRef: `cs_test_${id.slice(0, 8)}`, amountMinor: amount, currency: "USD", status: "requires_action", idempotencyKey: `checkout:${id}` });
  const pi = `pi_test_${id.slice(0, 8)}`;
  await sendStripe(checkoutSessionEvent("checkout.session.completed", { attemptId: id, invoiceId: invoice.id, amount, pi }));
  const [charge] = await db().select().from(transactions).where(and(eq(transactions.invoiceId, invoice.id), eq(transactions.kind, "charge")));
  expect(charge).toMatchObject({ status: "settled", providerTxnId: pi });
  return { invoice, charge, pi, rod };
}
const refundRows = (chargeId: string) => db().select().from(refunds).where(eq(refunds.transactionId, chargeId)).orderBy(refunds.createdAt);
const refundFailedEvent = (o: { re: string; pi: string; amount: number; type?: string }) => ({
  id: evtId("evt_refund"),
  object: "event",
  type: o.type ?? "refund.failed",
  created: Math.floor(Date.now() / 1000),
  livemode: false,
  data: { object: { id: o.re, object: "refund", amount: o.amount, currency: "usd", charge: "ch_x", payment_intent: o.pi, status: "failed", failure_reason: "lost_or_stolen_card" } },
});

describe("one Stripe client: pinned version, timeout, refused versus not known", () => {
  it("sends the pinned Stripe-Version and a timeout on every call, and the idempotency key on writes", async () => {
    const api = fakeStripe(() => ({ status: 200, body: { id: "x" } }));
    vi.stubGlobal("fetch", api.fn);
    await stripeRequest("GET", "/v1/balance");
    await stripeRequest("POST", "/v1/customers", { name: "Sample Payer" }, { idempotencyKey: "k1" });
    expect(STRIPE_API_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.[a-z]+$/);
    expect(api.calls.map((c) => c.headers.get("stripe-version"))).toEqual([STRIPE_API_VERSION, STRIPE_API_VERSION]);
    expect(api.calls.every((c) => c.signal instanceof AbortSignal)).toBe(true);
    expect(api.calls.map((c) => c.headers.get("idempotency-key"))).toEqual([null, "k1"]);
  });

  it("a hung connection is cut off by the timeout and reported as outcome not known", async () => {
    const hang = (_i: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason)));
    vi.stubGlobal("fetch", hang as unknown as typeof fetch);
    const e = await stripeRequest("POST", "/v1/payment_intents", { amount: 100 }, { idempotencyKey: "k", timeoutMs: 30 }).catch((x) => x);
    expect(e).toBeInstanceOf(StripeError);
    expect(e).toMatchObject({ status: null, definite: false });
    expect(e.message).toMatch(/timed out/);
    expect(outcomeUnknown(e)).toBe(true);
  });

  it("only a 4xx that Stripe sent is a definite refusal; network errors, 429, 5xx and idempotency conflicts are not", async () => {
    const outcome = async (a: Answer) => {
      vi.stubGlobal("fetch", fakeStripe(() => a).fn);
      const e = await stripeRequest("POST", "/v1/refunds", { amount: 1 }, { idempotencyKey: "k" }).catch((x) => x);
      return outcomeUnknown(e) ? "unknown" : "refused";
    };
    expect(await outcome({ status: 400, body: { error: { type: "invalid_request_error", message: "bad" } } })).toBe("refused");
    expect(await outcome({ status: 402, body: { error: { type: "card_error", code: "card_declined" } } })).toBe("refused");
    expect(await outcome({ status: 401, body: { error: { type: "invalid_request_error", message: "Invalid API Key" } } })).toBe("refused");
    expect(await outcome("no_answer")).toBe("unknown");
    expect(await outcome({ status: 429, body: { error: { type: "rate_limit_error" } } })).toBe("unknown");
    expect(await outcome({ status: 500, body: { error: { type: "api_error" } } })).toBe("unknown");
    expect(await outcome({ status: 503, body: {} })).toBe("unknown");
    expect(await outcome({ status: 409, body: { error: { type: "idempotency_error" } } })).toBe("unknown");
    expect(await outcome({ status: 400, body: { error: { type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters" } } })).toBe("unknown");
    // Errors that happen before anything is sent are definite; anything unexpected is not.
    expect(outcomeUnknown(new Error("surprise"))).toBe(true);
  });
});

describe("restricted keys and key modes", () => {
  it("recognises standard and restricted keys by prefix and accepts a restricted test key", async () => {
    expect(stripeKeyInfo("sk_test_abc")).toEqual({ mode: "test", restricted: false });
    expect(stripeKeyInfo("rk_test_abc")).toEqual({ mode: "test", restricted: true });
    expect(stripeKeyInfo("rk_live_abc")).toEqual({ mode: "live", restricted: true });
    expect(stripeKeyInfo("something-else")).toEqual({ mode: "unknown", restricted: false });
    expect(stripeKeyInfo("")).toBeNull();
    process.env.STRIPE_SECRET_KEY = "rk_test_fixture_not_real";
    expect(stripeAdapter.isConfigured()).toBe(true);
    const api = fakeStripe(() => ({ status: 200, body: { object: "balance", livemode: false } }));
    vi.stubGlobal("fetch", api.fn);
    await stripeRequest("GET", "/v1/balance");
    expect(api.calls[0].headers.get("authorization")).toBe("Bearer rk_test_fixture_not_real");
  });

  it("a live key, standard or restricted, is refused outside production before anything is sent", async () => {
    const api = fakeStripe(() => ({ status: 200, body: {} }));
    vi.stubGlobal("fetch", api.fn);
    for (const key of ["sk_live_fixture_not_real", "rk_live_fixture_not_real"]) {
      process.env.STRIPE_SECRET_KEY = key;
      const e = await stripeRequest("GET", "/v1/balance").catch((x) => x);
      expect(e.message).toMatch(/refused outside APP_MODE=production/);
      expect(outcomeUnknown(e)).toBe(false);
    }
    expect(api.calls).toHaveLength(0);
  });
});

describe("refunds: no answer, and refunds that fail later", () => {
  it("no answer leaves the request open, blocks a second refund of that payment, and is asked again with the same key", async () => {
    const { charge, rod, pi } = await paidByStripe();
    let api = fakeStripe(() => "no_answer");
    vi.stubGlobal("fetch", api.fn);
    const r = await requestRefund(db(), rod, { transactionId: charge.id, amountMinor: 5000, reason: "Sample: missed sessions" });
    expect(r.status).toBe("unknown");
    expect(r.message).toMatch(/not known yet/);
    expect(r.message).not.toMatch(/nothing was/i);
    const [row] = await refundRows(charge.id);
    expect(row).toMatchObject({ status: "requested", providerRefundId: null, idempotencyKey: `refund:${row.id}` });
    expect(api.calls[0].params.get("metadata[refund_id]")).toBe(row.id);
    expect(api.calls[0].headers.get("idempotency-key")).toBe(`refund:${row.id}`);
    const queued = await db().select().from(jobs).where(like(jobs.dedupeKey, `${REFUND_RESUME_JOB}:${row.id}:%`));
    expect(queued.map((j) => j.payload)).toEqual([{ refundId: row.id, resumeCount: 1 }]);
    expect(await db().select().from(tasks).where(eq(tasks.dedupeKey, `billing:refund-unknown:${row.id}:first`))).toHaveLength(1);

    // Staff press Refund again (any amount): refused, no second request with a new key.
    api = fakeStripe(() => ({ status: 200, body: { id: "re_should_not_exist", status: "succeeded" } }));
    vi.stubGlobal("fetch", api.fn);
    await expect(requestRefund(db(), rod, { transactionId: charge.id, amountMinor: 1000, reason: "Sample: again" })).rejects.toThrow(/has not been confirmed/);
    expect(api.calls).toHaveLength(0);
    expect(await refundRows(charge.id)).toHaveLength(1);

    // The job asks again: Stripe has no refund with our id, so the same request is repeated with the same key.
    api = fakeStripe((c) => (c.method === "GET" ? { status: 200, body: { object: "list", data: [{ id: "re_other", status: "succeeded", metadata: { refund_id: "another" } }] } } : { status: 200, body: { id: "re_resumed", status: "pending" } }));
    vi.stubGlobal("fetch", api.fn);
    expect(await resumeRefund(db(), { refundId: row.id, resumeCount: 1 })).toMatchObject({ status: "pending" });
    expect(api.calls.map((c) => `${c.method} ${c.path} ${c.headers.get("idempotency-key")}`)).toEqual(["GET /v1/refunds null", `POST /v1/refunds refund:${row.id}`]);
    expect(api.calls[0].params.get("payment_intent")).toBe(pi);
    expect((await refundRows(charge.id))[0]).toMatchObject({ status: "pending", providerRefundId: "re_resumed" });
    // Resolved: running the job again does nothing.
    expect(await resumeRefund(db(), { refundId: row.id, resumeCount: 2 })).toMatchObject({ status: "resolved" });
    expect(api.calls).toHaveLength(2);
  });

  it("asking again finds the refund the lost request created and sends nothing new", async () => {
    const { charge, rod } = await paidByStripe();
    vi.stubGlobal("fetch", fakeStripe(() => ({ status: 502, body: {} })).fn);
    expect((await requestRefund(db(), rod, { transactionId: charge.id, amountMinor: 5000, reason: "Sample" })).status).toBe("unknown");
    const [row] = await refundRows(charge.id);
    const api = fakeStripe(() => ({ status: 200, body: { object: "list", data: [{ id: "re_found", status: "succeeded", metadata: { refund_id: row.id } }] } }));
    vi.stubGlobal("fetch", api.fn);
    await resumeRefund(db(), { refundId: row.id, resumeCount: 1 });
    expect(api.calls.map((c) => c.method)).toEqual(["GET"]);
    expect((await refundRows(charge.id))[0]).toMatchObject({ status: "pending", providerRefundId: "re_found" });
  });

  it("a refusal Stripe sent marks the refund failed and allows another request", async () => {
    const { charge, rod } = await paidByStripe();
    vi.stubGlobal("fetch", fakeStripe(() => ({ status: 400, body: { error: { type: "invalid_request_error", message: "Charge has been charged back" } } })).fn);
    const r = await requestRefund(db(), rod, { transactionId: charge.id, amountMinor: 5000, reason: "Sample" });
    expect(r).toMatchObject({ status: "failed" });
    expect((await refundRows(charge.id))[0].status).toBe("failed");
    vi.stubGlobal("fetch", fakeStripe(() => ({ status: 200, body: { id: "re_second_try", status: "pending" } })).fn);
    expect((await requestRefund(db(), rod, { transactionId: charge.id, amountMinor: 5000, reason: "Sample" })).status).toBe("pending");
  });

  it("a refund that succeeded and later fails is reversed on the bill, marked failed, and staff are told", async () => {
    const { charge, rod, pi, invoice } = await paidByStripe(25000);
    vi.stubGlobal("fetch", fakeStripe(() => ({ status: 200, body: { id: "re_will_fail", status: "succeeded" } })).fn);
    await requestRefund(db(), rod, { transactionId: charge.id, amountMinor: 5000, reason: "Sample" });
    await sendStripe(chargeRefundedEvent({ pi, amount: 25000, amountRefunded: 5000 }));
    expect((await refundRows(charge.id))[0]).toMatchObject({ status: "succeeded", providerRefundId: "re_will_fail" });
    expect((await invoiceMoney(db(), invoice.id)).refundedMinor).toBe(5000);

    const failed = refundFailedEvent({ re: "re_will_fail", pi, amount: 5000 });
    expect((await sendStripe(failed)).body).toMatchObject({ outcome: "processed", detail: "refund failure recorded, entry reversed" });
    expect((await refundRows(charge.id))[0].status).toBe("failed");
    expect((await invoiceMoney(db(), invoice.id)).refundedMinor).toBe(0);
    const [t] = await db().select().from(tasks).where(eq(tasks.dedupeKey, "billing:refund-failed:re_will_fail"));
    expect(t).toMatchObject({ priority: "high", title: "A refund did not reach the customer" });
    // The same failure under the legacy event name (and a redelivery) changes nothing more.
    expect((await sendStripe(refundFailedEvent({ re: "re_will_fail", pi, amount: 5000, type: "charge.refund.updated" }))).body.detail).toBe("refund failure already recorded");
    expect((await invoiceMoney(db(), invoice.id)).refundedMinor).toBe(0);
    // The failed amount is refundable again, and a later cumulative total from Stripe is counted correctly.
    vi.stubGlobal("fetch", fakeStripe(() => ({ status: 200, body: { id: "re_again", status: "pending" } })).fn);
    expect((await requestRefund(db(), rod, { transactionId: charge.id, amountMinor: 25000, reason: "Sample: full" })).status).toBe("pending");
    await sendStripe(chargeRefundedEvent({ pi, amount: 25000, amountRefunded: 25000 }));
    expect((await invoiceMoney(db(), invoice.id)).refundedMinor).toBe(25000);
  });

  it("a refund that was never confirmed and then fails records no money and is marked failed", async () => {
    const { charge, rod, pi, invoice } = await paidByStripe();
    vi.stubGlobal("fetch", fakeStripe(() => ({ status: 200, body: { id: "re_pending_fail", status: "pending" } })).fn);
    await requestRefund(db(), rod, { transactionId: charge.id, amountMinor: 4000, reason: "Sample" });
    expect((await sendStripe(refundFailedEvent({ re: "re_pending_fail", pi, amount: 4000 }))).body.detail).toBe("refund failure recorded");
    expect((await refundRows(charge.id))[0].status).toBe("failed");
    expect(await db().select().from(transactions).where(and(eq(transactions.invoiceId, invoice.id), eq(transactions.kind, "refund")))).toHaveLength(0);
    // A refund update that is not a failure carries no money state.
    const ok = refundFailedEvent({ re: "re_fine", pi, amount: 100, type: "refund.updated" });
    (ok.data.object as { status: string }).status = "succeeded";
    expect((await sendStripe(ok)).body.outcome).toBe("ignored");
  });
});

describe("hosted Checkout reuses the payer's Stripe Customer", () => {
  const session = () => fakeStripe(() => ({ status: 200, body: { id: `cs_test_${randomUUID().slice(0, 8)}`, url: "https://checkout.stripe.com/c/pay/cs_test_fixture" } }));
  async function openInvoice(payerKey: string) {
    const rod = await viewerFor(ctx, "rod");
    const { invoice } = await db().transaction((tx) => createManualInvoice(tx, rod, { payerAccountId: ctx.payers[payerKey], lines: [{ description: "Sample drop-in", unitAmountMinor: 3000 }] }));
    return { invoice, rod };
  }

  it("sends customer (and no customer_email) when the payer has one, and no payment method list", async () => {
    const customer = await giveCustomer(ctx.payers.chris_parker);
    const { invoice, rod } = await openInvoice("chris_parker");
    const api = session();
    vi.stubGlobal("fetch", api.fn);
    expect((await startCheckout(db(), rod, { invoiceId: invoice.id, provider: "stripe", appUrl: "http://x" })).ok).toBe(true);
    const p = api.calls[0].params;
    expect(p.get("customer")).toBe(customer);
    expect(p.has("customer_email")).toBe(false);
    expect([...p.keys()].some((k) => k.includes("payment_method_types"))).toBe(false);
    expect(p.get("line_items[0][price_data][unit_amount]")).toBe(String(invoice.totalMinor));
    expect(api.calls[0].headers.get("stripe-version")).toBe(STRIPE_API_VERSION);
  });

  it("falls back to the billing email when the payer has no customer yet", async () => {
    const { invoice, rod } = await openInvoice("rivera");
    const api = session();
    vi.stubGlobal("fetch", api.fn);
    expect((await startCheckout(db(), rod, { invoiceId: invoice.id, provider: "stripe", appUrl: "http://x" })).ok).toBe(true);
    expect(api.calls[0].params.has("customer")).toBe(false);
  });
});

describe("webhooks from the wrong Stripe mode are rejected at the door", () => {
  const paidEvent = (o: { attemptId: string; invoiceId: string; amount: number; livemode: boolean }) => ({ ...checkoutSessionEvent("checkout.session.completed", o), livemode: o.livemode });
  async function openAttempt() {
    const rod = await viewerFor(ctx, "rod");
    const { invoice } = await db().transaction((tx) => createManualInvoice(tx, rod, { payerAccountId: ctx.payers.parker, lines: [{ description: "Sample", unitAmountMinor: 4000 }] }));
    const id = randomUUID();
    await db().insert(paymentAttempts).values({ id, orgId: ctx.orgId, invoiceId: invoice.id, provider: "stripe", providerRef: `cs_test_${id.slice(0, 8)}`, amountMinor: 4000, currency: "USD", status: "requires_action", idempotencyKey: `checkout:${id}` });
    return { invoice, attemptId: id };
  }
  const invStatus = async (id: string) => (await db().select().from(invoices).where(eq(invoices.id, id)))[0].status;

  it("a correctly signed LIVE event outside production pays nothing, is stored as rejected and shows on the staff list", async () => {
    expect(stripeExpectsLivemode()).toBe(false);
    const { invoice, attemptId } = await openAttempt();
    const ev = paidEvent({ attemptId, invoiceId: invoice.id, amount: 4000, livemode: true });
    const r = await sendStripe(ev);
    expect(r.httpStatus).toBe(200);
    expect(r.body).toMatchObject({ outcome: "rejected" });
    expect(await invStatus(invoice.id)).toBe("open");
    const [row] = await db().select().from(webhookEvents).where(eq(webhookEvents.providerEventId, ev.id));
    expect(row).toMatchObject({ status: "rejected", signatureVerified: true, type: "checkout.session.completed" });
    expect(row.error).toMatch(/LIVE event/);
    expect(JSON.stringify(row.payload)).not.toContain(attemptId);
    // Redelivery: still rejected, still one row, still unpaid.
    await sendStripe(ev);
    expect(await db().select().from(webhookEvents).where(eq(webhookEvents.providerEventId, ev.id))).toHaveLength(1);
    expect(await invStatus(invoice.id)).toBe("open");
    const seen = await recentRejectedWebhooks(db());
    expect(seen.rows.find((x) => x.id === row.id)).toMatchObject({ provider: "stripe", signatureVerified: true });
    expect(seen.last30Days).toBeGreaterThan(0);
    // The matching test event is applied as usual.
    await sendStripe(paidEvent({ attemptId, invoiceId: invoice.id, amount: 4000, livemode: false }));
    expect(await invStatus(invoice.id)).toBe("paid");
  });

  it("a TEST event on a production deployment running a live key is rejected; with a test key production still expects test events", async () => {
    const { invoice, attemptId } = await openAttempt();
    process.env.APP_MODE = "production";
    process.env.STRIPE_SECRET_KEY = "rk_live_fixture_not_real";
    expect(stripeExpectsLivemode()).toBe(true);
    const ev = paidEvent({ attemptId, invoiceId: invoice.id, amount: 4000, livemode: false });
    expect((await sendStripe(ev)).body).toMatchObject({ outcome: "rejected" });
    expect(await invStatus(invoice.id)).toBe("open");
    expect((await db().select().from(webhookEvents).where(eq(webhookEvents.providerEventId, ev.id)))[0].error).toMatch(/TEST event/);
    process.env.STRIPE_SECRET_KEY = "sk_test_fixture_not_real";
    expect(stripeExpectsLivemode()).toBe(false);
  });
});
