/**
 * Stripe Terminal, server-driven: the hub creates a card-present PaymentIntent and hands it to a reader
 * over the API; the reader collects the card. No Terminal SDK runs in the browser, and no card data
 * reaches this app. https://docs.stripe.com/terminal/payments/collect-card-payment?terminal-sdk-platform=server-driven
 *
 * Request shapes were exercised against a simulated reader in Stripe test mode on 2026-12-01 at the
 * pinned API version (docs/modules/billing.md, "Stripe sandbox round trips").
 *
 * Readers and Locations are set up by the owner in the Stripe dashboard. The hub only lists them and
 * remembers which ones the owner chose; it never creates a Location or registers a reader.
 */
import { stripeRequest } from "./stripe-http";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** Short timeout for the read-only list calls that render settings pages. */
const LIST_TIMEOUT_MS = 8_000;

export type TerminalReader = {
  id: string;
  label: string;
  deviceType: string;
  /** online | offline, as Stripe last saw the reader. */
  status: string;
  locationId: string | null;
  /** A reader that exists only in test mode and takes no real cards. */
  simulated: boolean;
};
export type TerminalLocation = { id: string; name: string };

function reader(o: Obj): TerminalReader {
  const type = str(o.device_type) ?? "unknown";
  return { id: String(o.id), label: str(o.label) ?? String(o.id), deviceType: type, status: str(o.status) ?? "unknown", locationId: str(o.location), simulated: type.startsWith("simulated") };
}

export async function fetchReaders(): Promise<TerminalReader[]> {
  const list = await stripeRequest("GET", "/v1/terminal/readers", { limit: 100 }, { timeoutMs: LIST_TIMEOUT_MS });
  return ((Array.isArray(list.data) ? list.data : []) as Obj[]).map(reader);
}

export async function fetchLocations(): Promise<TerminalLocation[]> {
  const list = await stripeRequest("GET", "/v1/terminal/locations", { limit: 100 }, { timeoutMs: LIST_TIMEOUT_MS });
  return ((Array.isArray(list.data) ? list.data : []) as Obj[]).map((l) => ({ id: String(l.id), name: str(l.display_name) ?? String(l.id) }));
}

export type CardPresentIntentRequest = {
  attemptId: string;
  invoiceId: string;
  invoiceNumber: string;
  amountMinor: number;
  currency: string;
  providerCustomerId: string | null;
  idempotencyKey: string;
};

/**
 * A PaymentIntent that only a card presented on a reader can pay. `capture_method=automatic`: the money
 * is captured when the card is accepted, there is no separate capture step to forget.
 * (`allowed_payment_method_types` is the pinned version's name for the method restriction; the older
 * `payment_method_types` is rejected.)
 */
export async function createCardPresentIntent(req: CardPresentIntentRequest): Promise<{ id: string; status: string | null }> {
  const pi = await stripeRequest(
    "POST",
    "/v1/payment_intents",
    {
      amount: req.amountMinor,
      currency: req.currency.toLowerCase(),
      "allowed_payment_method_types[0]": "card_present",
      capture_method: "automatic",
      customer: req.providerCustomerId ?? undefined,
      description: `Invoice ${req.invoiceNumber}`,
      "metadata[origin]": "terminal",
      "metadata[attempt_id]": req.attemptId,
      "metadata[invoice_id]": req.invoiceId,
      "metadata[method_type]": "card_present",
    },
    { idempotencyKey: req.idempotencyKey },
  );
  return { id: String(pi.id), status: str(pi.status) };
}

/** Hand the PaymentIntent to the reader: its screen asks for the card. */
export async function processOnReader(req: { readerId: string; paymentIntentId: string; idempotencyKey: string }): Promise<void> {
  await stripeRequest("POST", `/v1/terminal/readers/${encodeURIComponent(req.readerId)}/process_payment_intent`, { payment_intent: req.paymentIntentId }, { idempotencyKey: req.idempotencyKey });
}

/** Clear whatever the reader is doing (it stops asking for a card). */
export async function cancelReaderAction(readerId: string): Promise<void> {
  await stripeRequest("POST", `/v1/terminal/readers/${encodeURIComponent(readerId)}/cancel_action`, {});
}

/** Cancel the PaymentIntent so it can never be paid later. Returns Stripe's status for it. */
export async function cancelIntent(paymentIntentId: string): Promise<string | null> {
  const pi = await stripeRequest("POST", `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}/cancel`, {});
  return str(pi.status);
}

export async function fetchIntentStatus(paymentIntentId: string): Promise<string | null> {
  const pi = await stripeRequest("GET", `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`, {});
  return str(pi.status);
}
