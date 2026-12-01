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

