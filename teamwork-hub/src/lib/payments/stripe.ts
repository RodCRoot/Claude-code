import { createHmac, timingSafeEqual } from "node:crypto";
import { addDaysYmd, localToUtc, todayLocal } from "@/lib/time";
import {
  decodeHint,
  providerLocalYmd,
  type CheckoutRequest,
  type CheckoutResult,
  type LocalSubscriptionStatus,
  type NormalizedEvent,
  type ParsedWebhook,
  type PaymentProviderAdapter,
  type ProviderCapabilities,
  type RecurringPlan,
  type RecurringPlanRequest,
  type RefundRequest,
  type RefundResult,
  type SubscriptionCancelResult,
  type SubscriptionProviderAdapter,
  type SubscriptionStartRequest,
  type SubscriptionStartResult,
  type VerifyResult,
} from "./provider";
import { stripeExpectsLivemode, stripeRequest, type StripeParams } from "./stripe-http";

/** Stripe's documented default tolerance for webhook timestamps (5 minutes). https://docs.stripe.com/webhooks */
export const STRIPE_TOLERANCE_SECONDS = 300;

const ENV = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"];

/**
 * Parse `Stripe-Signature: t=…,v1=…,v1=…,v0=…`. Only v1 is honoured (v0 is a test-only
 * scheme and other schemes are ignored to prevent downgrade attacks).
 */
export function parseStripeSignatureHeader(header: string | null): { t: number | null; v1: string[] } {
  const out = { t: null as number | null, v1: [] as string[] };
  if (!header) return out;
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && /^\d+$/.test(v)) out.t = Number(v);
    if (k === "v1" && /^[0-9a-f]+$/i.test(v)) out.v1.push(v.toLowerCase());
  }
  return out;
}

/** HMAC-SHA256 of `${t}.${rawBody}` with the endpoint secret, hex encoded. */
export function stripeSignature(secret: string, t: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${t}.${rawBody}`, "utf8").digest("hex");
}

/** Build a header exactly like Stripe does — used by fixtures/tests only. */
export function signStripePayload(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${stripeSignature(secret, t, rawBody)}`;
}

export function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  now: Date = new Date(),
  toleranceSeconds = STRIPE_TOLERANCE_SECONDS,
): VerifyResult {
  const { t, v1 } = parseStripeSignatureHeader(header);
  if (t == null || v1.length === 0) return { ok: false, reason: "missing or malformed Stripe-Signature header" };
  const expected = Buffer.from(stripeSignature(secret, t, rawBody), "hex");
  const match = v1.some((sig) => {
    const got = Buffer.from(sig, "hex");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  if (!match) return { ok: false, reason: "signature mismatch" };
  const age = Math.abs(Math.floor(now.getTime() / 1000) - t);
  if (age > toleranceSeconds) return { ok: false, reason: `timestamp outside tolerance (${age}s)` };
  return { ok: true };
}

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : null);
const cur = (v: unknown) => (typeof v === "string" ? v.toUpperCase() : null);
const idOf = (v: unknown) => (typeof v === "string" ? v : v && typeof v === "object" ? str((v as Obj).id) : null);
const ymdFromUnix = (v: unknown) => (typeof v === "number" ? new Date(v * 1000).toISOString().slice(0, 10) : null);

function meta(o: Obj): Obj {
  return (o.metadata && typeof o.metadata === "object" ? o.metadata : {}) as Obj;
}

/**
 * The parsed payload is what gets stored in webhook_events. PaymentMethod events carry more than we may
 * keep (routing number, fingerprints, billing address): reduce them to the display fields we use.
 */
function redactMethodObject(type: string, o: Obj) {
  if (!type.startsWith("payment_method.")) return;
  const card = (o.card && typeof o.card === "object" ? o.card : null) as Obj | null;
  const bank = (o.us_bank_account && typeof o.us_bank_account === "object" ? o.us_bank_account : null) as Obj | null;
  for (const k of Object.keys(o)) if (!["id", "object", "customer", "type", "card", "us_bank_account", "created", "livemode"].includes(k)) delete o[k];
  if (card) o.card = { brand: card.brand, last4: card.last4, exp_month: card.exp_month, exp_year: card.exp_year };
  if (bank) o.us_bank_account = { bank_name: bank.bank_name, last4: bank.last4 };
}

/** Every event type the parser below acts on: the list to select on the dashboard webhook endpoint. */
export const STRIPE_WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "payment_intent.processing",
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "payment_intent.canceled",
  "charge.succeeded",
  "charge.updated",
  "charge.refunded",
  "charge.refund.updated",
  "refund.updated",
  "refund.failed",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "payout.paid",
  "payout.failed",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "setup_intent.succeeded",
  "setup_intent.requires_action",
  "setup_intent.setup_failed",
  "setup_intent.canceled",
  "payment_method.attached",
  "payment_method.updated",
  "payment_method.automatically_updated",
  "payment_method.detached",
  "mandate.updated",
  "terminal.reader.action_failed",
] as const;

/** Map a Stripe event to our provider-agnostic shape. Unknown types are explicitly ignored. */
export function normalizeStripeEvent(type: string, o: Obj): NormalizedEvent {
  switch (type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired": {
      if (o.mode === "setup") {
        // Setup mode saves a payment method; nothing is charged. Activation comes from setup_intent.succeeded.
        if (type !== "checkout.session.completed" && type !== "checkout.session.expired") return { kind: "ignored", reason: `setup-mode ${type} carries no state` };
        return {
          kind: "method_setup",
          status: type === "checkout.session.expired" ? "expired" : "session_completed",
          setupId: str(meta(o).setup_id) ?? str(o.client_reference_id),
          providerSessionId: str(o.id),
          providerSetupIntentId: idOf(o.setup_intent),
          providerCustomerId: idOf(o.customer),
          providerMethodId: null,
          mandateRef: null,
          verificationUrl: null,
        };
      }
      if (o.mode === "subscription") {
        // Subscription mode: money state arrives via invoice.paid; the completed session only links the subscription.
        const subId = idOf(o.subscription);
        if (type !== "checkout.session.completed" || !subId) return { kind: "ignored", reason: `subscription-mode ${type} carries no money state` };
        return {
          kind: "subscription_status",
          providerSubscriptionId: subId,
          hint: decodeHint(meta(o).membership_id ?? o.client_reference_id, meta(o).request_id),
          status: null,
          rawStatus: null,
          cancelAtPeriodEnd: null,
          cancelAt: null,
          currentPeriodEnd: null,
        };
      }
      const paymentStatus = str(o.payment_status);
      let status: "processing" | "succeeded" | "failed" | "expired";
      if (type === "checkout.session.async_payment_succeeded") status = "succeeded";
      else if (type === "checkout.session.async_payment_failed") status = "failed";
      else if (type === "checkout.session.expired") status = "expired";
      else if (paymentStatus === "paid") status = "succeeded";
      else if (paymentStatus === "unpaid") status = "processing"; // delayed-notification methods (e.g. ACH)
      else return { kind: "ignored", reason: `checkout.session.completed with payment_status=${paymentStatus}` };
      const types = Array.isArray(o.payment_method_types) ? (o.payment_method_types as string[]) : [];
      return {
        kind: "payment",
        status,
        attemptId: str(meta(o).attempt_id) ?? str(o.client_reference_id),
        providerRef: str(o.id),
        providerTxnId: idOf(o.payment_intent),
        amountMinor: num(o.amount_total),
        currency: cur(o.currency),
        methodType: str(meta(o).method_type) ?? (status === "processing" ? (types.includes("us_bank_account") ? "us_bank_account" : types[0] ?? null) : types.length === 1 ? types[0] : null),
      };
    }
    case "charge.refunded": {
      const pi = idOf(o.payment_intent) ?? str(o.id);
      const refunded = num(o.amount_refunded);
      if (!pi || refunded == null) return { kind: "ignored", reason: "charge.refunded without payment_intent/amount_refunded" };
      return { kind: "refund", providerTxnId: pi, providerRefundId: `${str(o.id)}:refunded:${refunded}`, cumulative: true, amountMinor: refunded, currency: cur(o.currency) ?? "USD", status: "succeeded" };
    }
    case "refund.failed":
    case "refund.updated":
    case "charge.refund.updated": {
      // A refund that was accepted can still fail later (closed card, bank refusal): the money returns to the
      // Stripe balance. Successful refunds keep coming from charge.refunded; only the failure is read here.
      const st = str(o.status);
      const of = idOf(o.payment_intent) ?? idOf(o.charge);
      const amount = num(o.amount);
      if (st !== "failed" && st !== "canceled") return { kind: "ignored", reason: `${type} with status ${st ?? "unknown"} (refund money state comes from charge.refunded)` };
      if (!of || amount == null || !str(o.id)) return { kind: "ignored", reason: `${type} without a payment or amount` };
      return { kind: "refund", providerTxnId: of, providerRefundId: String(o.id), cumulative: false, amountMinor: amount, currency: cur(o.currency) ?? "USD", status: "failed", failureReason: str(o.failure_reason) ?? st };
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const ev = (o.evidence_details ?? {}) as Obj;
      return {
        kind: "dispute",
        phase: type.endsWith("created") ? "created" : type.endsWith("closed") ? "closed" : "updated",
        providerDisputeId: str(o.id) ?? "unknown",
        providerTxnId: idOf(o.payment_intent) ?? idOf(o.charge),
        amountMinor: num(o.amount) ?? 0,
        currency: cur(o.currency) ?? "USD",
        status: str(o.status) ?? "unknown",
        reason: str(o.reason),
        evidenceDueBy: typeof ev.due_by === "number" ? new Date(ev.due_by * 1000) : null,
      };
    }
    case "payout.paid":
    case "payout.failed":
      return {
        kind: "payout",
        providerPayoutId: str(o.id) ?? "unknown",
        amountMinor: num(o.amount) ?? 0,
        currency: cur(o.currency) ?? "USD",
        status: str(o.status) ?? (type === "payout.paid" ? "paid" : "failed"),
        arrivalDate: ymdFromUnix(o.arrival_date),
      };
    case "invoice.paid":
    case "invoice.payment_failed":
    case "invoice.payment_action_required": {
      const lines = ((o.lines as Obj | undefined)?.data ?? []) as Obj[];
      // Prefer the subscription item line (prorations are listed first); fall back to the first line.
      const subLine = lines.find((l) => ((l.parent ?? {}) as Obj).type === "subscription_item_details") ?? lines[0];
      const period = (subLine?.period ?? {}) as Obj;
      const parent = (o.parent ?? {}) as Obj;
      const subDetails = (parent.subscription_details ?? {}) as Obj;
      const subMeta = (subDetails.metadata ?? {}) as Obj;
      // Line periods are [start, end) instants; the local service period ends the day before `end`.
      const endYmd = providerLocalYmd(period.end);
      return {
        kind: "subscription_invoice",
        status: type === "invoice.paid" ? "paid" : type === "invoice.payment_failed" ? "payment_failed" : "action_required",
        providerInvoiceId: str(o.id) ?? "unknown",
        // `invoice.subscription` / `invoice.payment_intent` exist only on API versions before 2025-03-31.basil.
        // On the pinned version the PaymentIntent is not on the invoice at all: it is resolved from the
        // invoice's payments before the event is applied (stripeAdapter.enrichEvent). Never the invoice id:
        // refunds and dispute/refund events are keyed by the PaymentIntent.
        providerSubscriptionId: idOf(subDetails.subscription) ?? idOf(o.subscription),
        providerTxnId: idOf(o.payment_intent),
        amountMinor: num(type === "invoice.paid" ? o.amount_paid : o.amount_due) ?? 0,
        currency: cur(o.currency) ?? "USD",
        periodStart: providerLocalYmd(period.start),
        periodEnd: endYmd ? addDaysYmd(endYmd, -1) : null,
        hint: decodeHint(subMeta.membership_id, subMeta.request_id),
        billingReason: str(o.billing_reason),
      };
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      const items = ((o.items as Obj | undefined)?.data ?? []) as Obj[];
      const periodEnd = providerLocalYmd(items[0]?.current_period_end ?? o.current_period_end);
      const raw = str(o.status);
      const cancelAtPeriodEnd = typeof o.cancel_at_period_end === "boolean" ? o.cancel_at_period_end : null;
      const cancelAt = providerLocalYmd(o.cancel_at) ?? (cancelAtPeriodEnd && periodEnd ? periodEnd : null);
      return {
        kind: "subscription_status",
        providerSubscriptionId: str(o.id) ?? "unknown",
        hint: decodeHint(meta(o).membership_id, meta(o).request_id),
        status: type === "customer.subscription.deleted" ? "cancelled" : mapStripeSubscriptionStatus(raw),
        rawStatus: raw,
        cancelAtPeriodEnd,
        // Same meaning as memberships.cancel_at: the first local day no longer covered.
        cancelAt,
        currentPeriodEnd: periodEnd ? addDaysYmd(periodEnd, -1) : null,
      };
    }
    case "setup_intent.succeeded":
    case "setup_intent.requires_action":
    case "setup_intent.setup_failed":
    case "setup_intent.canceled": {
      const next = (o.next_action ?? {}) as Obj;
      const micro = (next.verify_with_microdeposits ?? {}) as Obj;
      const err = (o.last_setup_error ?? {}) as Obj;
      if (type === "setup_intent.requires_action" && next.type !== "verify_with_microdeposits") {
        return { kind: "ignored", reason: `setup_intent.requires_action (${String(next.type ?? "unknown")}) is completed on the hosted page` };
      }
      return {
        kind: "method_setup",
        status: type === "setup_intent.succeeded" ? "succeeded" : type === "setup_intent.requires_action" ? "requires_verification" : "failed",
        setupId: str(meta(o).setup_id),
        providerSessionId: null,
        providerSetupIntentId: str(o.id),
        providerCustomerId: idOf(o.customer),
        providerMethodId: idOf(o.payment_method) ?? idOf(err.payment_method),
        mandateRef: idOf(o.mandate),
        verificationUrl: str(micro.hosted_verification_url),
        failureCode: str(err.code) ?? (type === "setup_intent.canceled" ? "canceled" : null),
        failureMessage: str(err.message),
      };
    }
    case "payment_method.attached":
    case "payment_method.updated":
    case "payment_method.automatically_updated":
    case "payment_method.detached": {
      const id = str(o.id);
      if (!id) return { kind: "ignored", reason: `${type} without an id` };
      const card = (o.card ?? {}) as Obj;
      const bank = (o.us_bank_account ?? {}) as Obj;
      const t = str(o.type);
      // Only display fields are read. Fingerprints, routing numbers and anything else are never stored.
      return {
        kind: "method_update",
        phase: type.endsWith("attached") ? "attached" : type.endsWith("detached") ? "detached" : "updated",
        providerMethodId: id,
        providerCustomerId: idOf(o.customer),
        type: t,
        brand: t === "card" ? str(card.brand) : null,
        bankName: t === "us_bank_account" ? str(bank.bank_name) : null,
        last4: t === "card" ? str(card.last4) : t === "us_bank_account" ? str(bank.last4) : null,
        expMonth: t === "card" ? num(card.exp_month) : null,
        expYear: t === "card" ? num(card.exp_year) : null,
      };
    }
    case "mandate.updated": {
      const id = str(o.id);
      if (!id) return { kind: "ignored", reason: "mandate.updated without an id" };
      return { kind: "mandate", mandateRef: id, providerMethodId: idOf(o.payment_method), status: str(o.status) ?? "unknown" };
    }
    case "payment_intent.processing":
    case "payment_intent.succeeded":
    case "payment_intent.payment_failed":
    case "payment_intent.canceled": {
      // Only PaymentIntents the hub created itself are driven by PaymentIntent events: off-session autopay
      // charges and card-reader payments. Hosted Checkout payments keep using checkout.session.* (a payer
      // can fail one card and succeed with another inside one session).
      const origin = str(meta(o).origin);
      if (origin !== "autopay" && origin !== "terminal") return { kind: "ignored", reason: `${type} for a payment not created by autopay or a card reader` };
      const err = (o.last_payment_error ?? {}) as Obj;
      const errPm = (err.payment_method ?? {}) as Obj;
      const types = Array.isArray(o.payment_method_types) ? (o.payment_method_types as string[]) : [];
      return {
        kind: "payment",
        status: type === "payment_intent.processing" ? "processing" : type === "payment_intent.succeeded" ? "succeeded" : "failed",
        attemptId: str(meta(o).attempt_id),
        providerRef: str(o.id),
        providerTxnId: str(o.id),
        amountMinor: num(type === "payment_intent.succeeded" ? (o.amount_received ?? o.amount) : o.amount),
        currency: cur(o.currency),
        methodType: str(meta(o).method_type) ?? str(errPm.type) ?? (types.length === 1 ? types[0] : null),
        failureCode: type === "payment_intent.canceled" ? "canceled" : (str(err.decline_code) ?? str(err.code)),
        failureMessage: str(err.message),
      };
    }
    case "terminal.reader.action_failed": {
      // The reader gave up on a payment it was asked to take (nobody presented a card, the card was declined,
      // the reader lost its connection). Nothing was charged by this action.
      const action = (o.action ?? {}) as Obj;
      const pi = idOf(((action.process_payment_intent ?? {}) as Obj).payment_intent);
      if (action.type !== "process_payment_intent" || !pi) return { kind: "ignored", reason: "reader action that is not a payment" };
      return { kind: "payment", status: "failed", attemptId: null, providerRef: pi, providerTxnId: pi, amountMinor: null, currency: null, methodType: "card_present", failureCode: str(action.failure_code) ?? "reader_failed", failureMessage: str(action.failure_message) };
    }
    case "charge.succeeded":
    case "charge.updated": {
      const bt = idOf(o.balance_transaction);
      const pi = idOf(o.payment_intent);
      if (!bt || !pi) return { kind: "ignored", reason: `${type} without a balance transaction yet` };
      return { kind: "fee_hint", providerTxnId: pi, balanceTransactionId: bt };
    }
    default:
      return { kind: "ignored", reason: `unhandled event type ${type}` };
  }
}

/** https://docs.stripe.com/api/subscriptions/object (status enum) → local meaning. */
export function mapStripeSubscriptionStatus(raw: string | null): LocalSubscriptionStatus | null {
  switch (raw) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
    case "unpaid":
      return "past_due";
    case "canceled":
      return "cancelled";
    case "incomplete":
      return "pending";
    case "incomplete_expired":
      return "setup_expired";
    case "paused":
      return "paused";
    default:
      return null;
  }
}

export const stripeAdapter: PaymentProviderAdapter = {
  name: "stripe",
  isConfigured: () => ENV.every((n) => !!process.env[n]),
  missingEnv: () => ENV.filter((n) => !process.env[n]),
  capabilities: stripeCapabilities,

  async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
    // One line for the exact invoice total (discounts and sales tax already applied server-side; Stripe Tax is not used).
    // No payment method list is sent: the hosted page offers what the account's dashboard settings enable.
    const json = await stripeRequest(
      "POST",
      "/v1/checkout/sessions",
      {
        mode: "payment",
        client_reference_id: req.attemptId,
        success_url: req.successUrl,
        cancel_url: req.cancelUrl,
        // The payer's existing Customer keeps saved cards and payments together; Stripe refuses both fields at once.
        customer: req.providerCustomerId ?? undefined,
        customer_email: req.providerCustomerId ? undefined : (req.customerEmail ?? undefined),
        "line_items[0][quantity]": 1,
        "line_items[0][price_data][currency]": req.currency.toLowerCase(),
        "line_items[0][price_data][unit_amount]": req.amountMinor,
        "line_items[0][price_data][product_data][name]": `Invoice ${req.invoiceNumber}`,
        "metadata[attempt_id]": req.attemptId,
        "metadata[invoice_id]": req.invoiceId,
        "payment_intent_data[metadata][attempt_id]": req.attemptId,
        "payment_intent_data[metadata][invoice_id]": req.invoiceId,
      },
      { idempotencyKey: req.idempotencyKey },
    );
    return { providerRef: String(json.id), checkoutUrl: String(json.url), status: "created" };
  },

  async verifyWebhook(rawBody, headers, now) {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) return { ok: false, reason: "STRIPE_WEBHOOK_SECRET not configured", notConfigured: true };
    return verifyStripeSignature(rawBody, headers.get("stripe-signature"), secret, now);
  },

  parseEvent(rawBody: string): ParsedWebhook {
    const payload = JSON.parse(rawBody) as Obj;
    const type = String(payload.type ?? "unknown");
    const obj = ((payload.data as Obj | undefined)?.object ?? {}) as Obj;
    redactMethodObject(type, obj);
    return {
      providerEventId: String(payload.id ?? ""),
      type,
      createdAt: typeof payload.created === "number" ? new Date(payload.created * 1000) : null,
      livemode: typeof payload.livemode === "boolean" ? payload.livemode : null,
      payload,
      event: normalizeStripeEvent(type, obj),
    };
  },

  expectsLivemode: stripeExpectsLivemode,

  /**
   * Subscription invoices: find the PaymentIntent (or charge) that paid the invoice. The invoice event does
   * not carry it on current API versions; `GET /v1/invoice_payments?invoice=…` does.
   */
  async enrichEvent(ev: NormalizedEvent): Promise<NormalizedEvent> {
    if (ev.kind !== "subscription_invoice" || ev.status !== "paid" || ev.providerTxnId || ev.amountMinor <= 0) return ev;
    const list = await stripeRequest("GET", "/v1/invoice_payments", { invoice: ev.providerInvoiceId, status: "paid", limit: 10 });
    for (const p of (Array.isArray(list.data) ? list.data : []) as Obj[]) {
      const pay = (p.payment ?? {}) as Obj;
      const id = idOf(pay.payment_intent) ?? idOf(pay.charge);
      if (id) return { ...ev, providerTxnId: id };
    }
    // Paid without a card or bank payment (customer balance, marked paid by hand): there is nothing to refund through the API.
    return ev;
  },

  async refund(req: RefundRequest): Promise<RefundResult> {
    const json = await stripeRequest(
      "POST",
      "/v1/refunds",
      { ...refundTarget(req.providerTxnId), amount: req.amountMinor, "metadata[reason]": req.reason?.slice(0, 500) ?? undefined, "metadata[refund_id]": req.refundId ?? undefined },
      { idempotencyKey: req.idempotencyKey },
    );
    return { providerRefundId: String(json.id), status: refundStatus(json.status) };
  },

  /** A refund we may already have created (matched by our own id in its metadata), or null when Stripe has none. */
  async findRefund(req: { providerTxnId: string; refundId: string }): Promise<RefundResult | null> {
    const list = await stripeRequest("GET", "/v1/refunds", { ...refundTarget(req.providerTxnId), limit: 100 });
    const hit = ((Array.isArray(list.data) ? list.data : []) as Obj[]).find((r) => str(meta(r).refund_id) === req.refundId);
    return hit ? { providerRefundId: String(hit.id), status: refundStatus(hit.status) } : null;
  },
};

const refundTarget = (providerTxnId: string): Record<string, string> => (providerTxnId.startsWith("ch_") ? { charge: providerTxnId } : { payment_intent: providerTxnId });
const refundStatus = (v: unknown): RefundResult["status"] => (v === "succeeded" ? "succeeded" : v === "failed" || v === "canceled" ? "failed" : "pending");

export function stripeCapabilities(): ProviderCapabilities {
  return {
    label: "Stripe",
    oneTimeCheckout: { supported: true, evidence: "verified_docs", note: "Checkout Sessions (mode=payment), hosted page; fulfilment must be webhook-driven.", source: "https://docs.stripe.com/checkout/fulfillment" },
    recurring: { supported: true, evidence: "verified_docs", note: "Stripe Billing: recurring Price per product version (lookup_key), Checkout Session mode=subscription with subscription_data.metadata + billing_cycle_anchor; invoice.paid / invoice.payment_failed / customer.subscription.* drive local state. Request shapes and invoice.paid checked in Stripe test mode (2026-12-01); the hosted subscription page itself was not driven.", source: "https://docs.stripe.com/billing/subscriptions/webhooks" },
    savedMethods: { supported: true, evidence: "verified_docs", note: "Checkout in setup mode saves a card or US bank account to a Customer; Teamwork stores the reference, brand/bank name and last four only. Off-session PaymentIntents charge it for autopay. Exercised in Stripe test mode (2026-12-01).", source: "https://docs.stripe.com/payments/save-and-reuse" },
    bankDebit: { supported: true, evidence: "verified_docs", note: "ACH Direct Debit: delayed notification, up to 4 business days; can fail after initial success (arrives as a dispute). Disputes up to 60 days.", source: "https://docs.stripe.com/payments/ach-direct-debit" },
    refundsViaApi: { supported: true, evidence: "verified_docs", note: "Refunds API with Idempotency-Key (keys ≥24h old may be pruned). ACH: full refunds only, async up to 3 business days.", source: "https://docs.stripe.com/api/idempotent_requests" },
    disputesViaWebhook: { supported: true, evidence: "verified_docs", note: "charge.dispute.created / closed.", source: "https://docs.stripe.com/payments/ach-direct-debit" },
    webhookVerification: { supported: true, evidence: "verified_docs", note: "Stripe-Signature t=…,v1=…; HMAC-SHA256 of `${t}.${rawBody}`; constant-time compare; 5-minute default tolerance. Implemented locally with node:crypto.", source: "https://docs.stripe.com/webhooks" },
    currencies: ["USD"],
    regions: "US account; ACH customers must be in the US (USD).",
    envVars: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PUBLISHABLE_KEY"],
  };
}

// ---------------------------------------------------------------------------
// Stripe Billing subscriptions (Checkout Session in subscription mode)
// ---------------------------------------------------------------------------

/** Kept for callers that predate stripe-http: one Stripe call with the pinned version, a timeout and classified errors. */
export function stripeCall(method: "GET" | "POST", path: string, params: StripeParams, idempotencyKey?: string): Promise<Obj> {
  return stripeRequest(method, path, params, { idempotencyKey });
}

/**
 * Deterministic lookup key for the recurring price of one immutable product version at one net amount.
 * https://docs.stripe.com/api/prices/create (lookup_key ≤ 200 chars) and /api/prices/list (lookup_keys filter).
 */
export function stripeLookupKey(req: Pick<RecurringPlanRequest, "orgId" | "productVersionId" | "amountMinor" | "currency">) {
  return `twhub:${req.orgId}:${req.productVersionId}:${req.amountMinor}:${req.currency.toLowerCase()}`;
}

/** Unix seconds for local midnight of a facility date (Stripe timestamps are UTC instants). */
export function unixAtLocalMidnight(ymd: string): number {
  return Math.floor(localToUtc(ymd, "00:00").getTime() / 1000);
}

export const stripeSubscriptions: SubscriptionProviderAdapter = {
  name: "stripe",
  label: "Stripe subscription",
  isConfigured: () => ENV.every((n) => !!process.env[n]),
  missingEnv: () => ENV.filter((n) => !process.env[n]),

  async ensurePlan(req: RecurringPlanRequest): Promise<RecurringPlan> {
    const lookupKey = stripeLookupKey(req);
    const found = await stripeCall("GET", "/v1/prices", { "lookup_keys[0]": lookupKey, limit: 1 });
    const existing = Array.isArray(found.data) ? (found.data as Obj[])[0] : undefined;
    if (existing && str(existing.id)) {
      if (num(existing.unit_amount) !== req.amountMinor || cur(existing.currency) !== req.currency.toUpperCase()) {
        throw new Error(`Stripe price ${String(existing.id)} for ${lookupKey} does not match ${req.amountMinor} ${req.currency}; refusing to reuse it.`);
      }
      return { providerProductId: idOf(existing.product) ?? "", providerPlanId: String(existing.id), created: false };
    }
    const price = await stripeCall(
      "POST",
      "/v1/prices",
      {
        currency: req.currency.toLowerCase(),
        unit_amount: req.amountMinor,
        "recurring[interval]": req.interval,
        "recurring[interval_count]": req.intervalCount,
        lookup_key: lookupKey,
        "product_data[name]": `${req.productName} (v${req.versionNumber})`,
        "metadata[product_version_id]": req.productVersionId,
        "metadata[org_id]": req.orgId,
      },
      req.idempotencyKey,
    );
    return { providerProductId: idOf(price.product) ?? "", providerPlanId: String(price.id), created: true };
  },

  async startSubscription(req: SubscriptionStartRequest): Promise<SubscriptionStartResult> {
    // A future billing_cycle_anchor with proration_behavior=none defers the first charge to the date
    // Teamwork would otherwise have billed next (https://docs.stripe.com/api/checkout/sessions/create, subscription_data).
    const anchor = req.firstChargeDate && req.firstChargeDate > todayLocal() ? unixAtLocalMidnight(req.firstChargeDate) : null;
    const session = await stripeCall(
      "POST",
      "/v1/checkout/sessions",
      {
        mode: "subscription",
        "line_items[0][price]": req.providerPlanId,
        "line_items[0][quantity]": 1,
        success_url: req.successUrl,
        cancel_url: req.cancelUrl,
        customer: req.providerCustomerId ?? undefined,
        customer_email: req.providerCustomerId ? undefined : (req.customerEmail ?? undefined),
        client_reference_id: req.membershipId,
        "metadata[membership_id]": req.membershipId,
        "metadata[request_id]": req.requestId,
        "subscription_data[metadata][membership_id]": req.membershipId,
        "subscription_data[metadata][request_id]": req.requestId,
        "subscription_data[description]": req.description.slice(0, 500),
        "subscription_data[billing_cycle_anchor]": anchor ?? undefined,
        "subscription_data[proration_behavior]": anchor ? "none" : undefined,
      },
      req.idempotencyKey,
    );
    if (!str(session.url)) throw new Error("Stripe did not return a Checkout URL");
    return { providerRef: String(session.id), approvalUrl: String(session.url), providerSubscriptionId: idOf(session.subscription) };
  },

  async cancelAtPeriodEnd(req): Promise<SubscriptionCancelResult> {
    const sub = await stripeCall(
      "POST",
      `/v1/subscriptions/${encodeURIComponent(req.providerSubscriptionId)}`,
      { cancel_at_period_end: "true", "metadata[teamwork_cancel_reason]": req.reason.slice(0, 500) },
      req.idempotencyKey,
    );
    const items = ((sub.items as Obj | undefined)?.data ?? []) as Obj[];
    const end = providerLocalYmd(items[0]?.current_period_end ?? sub.current_period_end);
    return { paidThrough: end ? addDaysYmd(end, -1) : null, immediate: false };
  },
};
