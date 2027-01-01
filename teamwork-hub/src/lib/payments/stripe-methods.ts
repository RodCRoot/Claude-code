/**
 * Stripe saved payment methods and off-session charges.
 *
 * - Collection is on Stripe-hosted Checkout in `setup` mode: no card or bank number reaches this app.
 *   https://docs.stripe.com/payments/save-and-reuse and
 *   https://docs.stripe.com/payments/ach-direct-debit/set-up-payment?payment-ui=checkout
 * - Autopay charges a saved method with an off-session PaymentIntent (`off_session=true`, `confirm=true`).
 * - Request shapes were exercised against a Stripe test-mode account on 2026-12-01 at the pinned API
 *   version (see docs/modules/billing.md, "Stripe sandbox round trips"). On that version
 *   `payment_method_types` is rejected; the one type a call is for goes in `allowed_payment_method_types`.
 */
import {
  type OffSessionChargeRequest,
  type OffSessionChargeResult,
  type SavedMethodProviderAdapter,
  type SetupSessionRequest,
} from "./provider";
import { stripeCall } from "./stripe";
import { StripeError, stripeRequest } from "./stripe-http";

const ENV = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"];
type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const idOf = (v: unknown) => (typeof v === "string" ? v : v && typeof v === "object" ? str((v as Obj).id) : null);

function chargeResult(pi: Obj): OffSessionChargeResult {
  const status = str(pi.status);
  const last = (pi.last_payment_error ?? {}) as Obj;
  if (status === "requires_payment_method" || status === "canceled") {
    return { providerRef: str(pi.id), status: "declined", failureCode: str(last.decline_code) ?? str(last.code) ?? "provider_failed", failureMessage: str(last.message) };
  }
  if (status === "requires_action" || status === "requires_confirmation") {
    return { providerRef: str(pi.id), status: "requires_action", failureCode: "authentication_required", failureMessage: "The bank asked the cardholder to approve this payment in person." };
  }
  // succeeded / processing: money state still comes only from the verified webhook.
  return { providerRef: str(pi.id), status: "submitted", failureCode: null, failureMessage: null };
}

export const stripeSavedMethods: SavedMethodProviderAdapter = {
  name: "stripe",
  isConfigured: () => ENV.every((n) => !!process.env[n]),
  missingEnv: () => ENV.filter((n) => !process.env[n]),

  async ensureCustomer(req) {
    const c = await stripeCall(
      "POST",
      "/v1/customers",
      { name: req.name.slice(0, 200), email: req.email ?? undefined, "metadata[payer_account_id]": req.payerAccountId, "metadata[org_id]": req.orgId },
      req.idempotencyKey,
    );
    const id = str(c.id);
    if (!id) throw new Error("Stripe did not return a customer id");
    return id;
  },

  async createSetupSession(req: SetupSessionRequest) {
    const session = await stripeCall(
      "POST",
      "/v1/checkout/sessions",
      {
        mode: "setup",
        customer: req.providerCustomerId,
        // Setup mode has no amount, so Stripe asks for the currency the method will be charged in.
        currency: "usd",
        // The family chose "card" or "bank account" in the hub (a bank account needs the debit authorization
        // they accepted there), so the hosted page is limited to that one type.
        "allowed_payment_method_types[0]": req.type,
        // Instant verification through Financial Connections, with Stripe's manual-entry + microdeposit fallback.
        "payment_method_options[us_bank_account][financial_connections][permissions][0]": req.type === "us_bank_account" ? "payment_method" : undefined,
        success_url: req.successUrl,
        cancel_url: req.cancelUrl,
        client_reference_id: req.setupId,
        "metadata[setup_id]": req.setupId,
        "setup_intent_data[metadata][setup_id]": req.setupId,
      },
      req.idempotencyKey,
    );
    if (!str(session.url)) throw new Error("Stripe did not return a Checkout URL");
    return { providerSessionId: String(session.id), url: String(session.url), providerSetupIntentId: idOf(session.setup_intent) };
  },

  async chargeSavedMethod(req: OffSessionChargeRequest): Promise<OffSessionChargeResult> {
    try {
      const pi = await stripeRequest(
        "POST",
        "/v1/payment_intents",
        {
          amount: req.amountMinor,
          currency: req.currency.toLowerCase(),
          customer: req.providerCustomerId,
          payment_method: req.providerMethodId,
          // Exactly the type of the saved method being charged. Without it a bank account is refused unless
          // ACH happens to be switched on in the dashboard's payment method settings (checked in the sandbox).
          "allowed_payment_method_types[0]": req.methodType,
          off_session: "true",
          confirm: "true",
          mandate: req.methodType === "us_bank_account" ? req.mandateRef : null,
          description: `Invoice ${req.invoiceNumber}`,
          "metadata[origin]": "autopay",
          "metadata[attempt_id]": req.attemptId,
          "metadata[invoice_id]": req.invoiceId,
          "metadata[method_type]": req.methodType,
        },
        { idempotencyKey: req.idempotencyKey },
      );
      return chargeResult(pi);
    } catch (e) {
      // A card decline (and "authentication required" off-session) comes back as HTTP 402 with the PaymentIntent inside the error.
      if (e instanceof StripeError && e.definite && (e.status === 402 || e.type === "card_error")) {
        const pi = (e.body?.payment_intent && typeof e.body.payment_intent === "object" ? e.body.payment_intent : null) as Obj | null;
        if (e.code === "authentication_required") {
          return { providerRef: idOf(pi), status: "requires_action", failureCode: "authentication_required", failureMessage: str(e.body?.message) ?? "The bank asked the cardholder to approve this payment in person." };
        }
        return { providerRef: idOf(pi), status: "declined", failureCode: e.declineCode ?? e.code ?? "card_declined", failureMessage: str(e.body?.message) };
      }
      throw e;
    }
  },

  /**
   * The PaymentIntent an earlier, unanswered charge request may have created, found by our attempt id in
   * its metadata among the customer's recent payments. Null = Stripe has no such payment.
   */
  async findCharge(req: { providerCustomerId: string; attemptId: string }): Promise<OffSessionChargeResult | null> {
    const list = await stripeRequest("GET", "/v1/payment_intents", { customer: req.providerCustomerId, limit: 100 });
    const hit = ((Array.isArray(list.data) ? list.data : []) as Obj[]).find((pi) => str(((pi.metadata ?? {}) as Obj).attempt_id) === req.attemptId);
    return hit ? chargeResult(hit) : null;
  },

  async detachMethod(req) {
    await stripeCall("POST", `/v1/payment_methods/${encodeURIComponent(req.providerMethodId)}/detach`, {}, req.idempotencyKey);
  },

  async fetchFee(paymentIntentId) {
    // The fee lives on the charge's balance transaction (https://docs.stripe.com/api/balance_transactions/object).
    const pi = await stripeCall("GET", `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`, { "expand[0]": "latest_charge.balance_transaction" });
    const charge = (pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge : {}) as Obj;
    const bt = (charge.balance_transaction && typeof charge.balance_transaction === "object" ? charge.balance_transaction : null) as Obj | null;
    if (!bt || typeof bt.fee !== "number" || !Number.isInteger(bt.fee)) return null;
    return { feeMinor: bt.fee, currency: String(bt.currency ?? "usd").toUpperCase() };
  },
};
