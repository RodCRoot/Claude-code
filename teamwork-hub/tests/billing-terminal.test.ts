/**
 * Card reader at the desk (Stripe Terminal, server-driven). Every Stripe call goes to a fake fetch and
 * every event is a locally signed fixture: nothing here reaches Stripe.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { inventoryMovements, invoices, jobs, organizations, paymentAttempts, transactions } from "@/db/schema";
import { createProduct, setProductTaxable } from "@/lib/billing/catalog";
import { startCheckout } from "@/lib/billing/checkout";
import { createManualInvoice, invoiceMoney, recordManualPayment } from "@/lib/billing/invoices";
import { adjustStock, quickSale } from "@/lib/billing/pos";
import { saveSalesTax } from "@/lib/billing/sales-tax";
import { cancelFailedIntent, cancelReaderPayment, deskReaderView, listReaders, readerPaymentView, saveTerminalSettings, startReaderPayment, TERMINAL_CANCEL_JOB, terminalSettings } from "@/lib/billing/terminal";
import { addVariants } from "@/lib/billing/variants";
import { STRIPE_API_VERSION } from "@/lib/payments/stripe-http";
import { TEST_WHSEC, evtId } from "./fixtures/payments/stripe";
import { paymentIntentEvent } from "./fixtures/payments/methods";
import { sendStripe } from "./billing-helpers";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

const T = "2026-03-02";
let ctx: Awaited<ReturnType<typeof seedOrg>>;
const db = () => testDb();
const who = (k: string) => viewerFor(ctx, k);
const READER = { id: "tmr_fixture_front", object: "terminal.reader", label: "Front desk reader", device_type: "stripe_s700", status: "online", location: "tml_fixture_gym" };
const SIM = { id: "tmr_fixture_sim", object: "terminal.reader", label: "Simulated reader", device_type: "simulated_stripe_s700", status: "online", location: "tml_fixture_other" };

type Call = { method: string; path: string; params: URLSearchParams; key: string | null; version: string | null };
type Answer = { status: number; body: Record<string, unknown> } | "no_answer" | undefined;
/** A Stripe account with one physical reader. `on` overrides the answer for one call. */
function fakeStripe(on: (c: Call) => Answer = () => undefined) {
  const calls: Call[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const h = new Headers(init?.headers);
    const c: Call = { method, path: url.pathname, params: new URLSearchParams(method === "POST" ? String(init?.body ?? "") : url.search), key: h.get("idempotency-key"), version: h.get("stripe-version") };
    calls.push(c);
    const json = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const o = on(c);
    if (o === "no_answer") throw new TypeError("fetch failed");
    if (o) return json(o.status, o.body);
    if (c.path === "/v1/terminal/readers") return json(200, { object: "list", data: [READER, SIM] });
    if (c.path === "/v1/terminal/locations") return json(200, { object: "list", data: [{ id: "tml_fixture_gym", display_name: "Sample Gym" }, { id: "tml_fixture_other", display_name: "Sample Other" }] });
    if (c.path === "/v1/payment_intents" && method === "POST") return json(200, { id: `pi_test_${(c.params.get("metadata[attempt_id]") ?? "").slice(0, 8)}`, object: "payment_intent", status: "requires_payment_method" });
    if (/\/process_payment_intent$/.test(c.path)) return json(200, { ...READER, action: { type: "process_payment_intent", status: "in_progress" } });
    if (/\/cancel_action$/.test(c.path)) return json(200, { ...READER, action: null });
    if (/^\/v1\/payment_intents\/[^/]+\/cancel$/.test(c.path)) return json(200, { id: c.path.split("/")[3], status: "canceled" });
    if (/^\/v1\/payment_intents\/[^/]+$/.test(c.path)) return json(200, { id: c.path.split("/")[3], status: "requires_payment_method" });
    return json(404, { error: { type: "invalid_request_error", message: `unmocked ${method} ${c.path}` } });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

beforeAll(async () => {
  ctx = await seedOrg(T, { modules: ["billing"] });
});
beforeEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = TEST_WHSEC;
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture_not_real";
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_SECRET_KEY;
  await closeTestDb();
});

async function chooseReader() {
  vi.stubGlobal("fetch", fakeStripe().fn);
  await db().transaction(async (tx) => saveTerminalSettings(tx, await who("rod"), { locationId: "tml_fixture_gym", readerIds: [READER.id] }));
}
async function openBill(amount = 4200) {
  const { invoice } = await db().transaction(async (tx) => createManualInvoice(tx, await who("rod"), { payerAccountId: ctx.payers.parker, lines: [{ description: "Sample drop-in", unitAmountMinor: amount }] }));
  return invoice;
}
const attemptsOf = (invoiceId: string) => db().select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, invoiceId)).orderBy(paymentAttempts.createdAt);
const invRow = async (id: string) => (await db().select().from(invoices).where(eq(invoices.id, id)))[0];
const piEvent = (type: "payment_intent.succeeded" | "payment_intent.payment_failed" | "payment_intent.canceled", a: { id: string; invoiceId: string; providerRef: string | null; amountMinor: number }, extra: { code?: string; declineCode?: string } = {}) =>
  paymentIntentEvent(type, { pi: a.providerRef!, attemptId: a.id, invoiceId: a.invoiceId, amount: a.amountMinor, methodType: "card_present", origin: "terminal", ...extra });

describe("settings: which readers the desk uses", () => {
  it("lists the account's readers without creating anything, stores only chosen ones, and only owner/admin may choose", async () => {
    const api = fakeStripe();
    vi.stubGlobal("fetch", api.fn);
    const listing = await listReaders();
    expect(listing).toMatchObject({ configured: true, error: null });
    expect(listing.readers.map((r) => [r.id, r.simulated])).toEqual([[READER.id, false], [SIM.id, true]]);
    expect(api.calls.every((c) => c.method === "GET" && c.version === STRIPE_API_VERSION)).toBe(true);

    await expect(db().transaction(async (tx) => saveTerminalSettings(tx, await who("erin"), { locationId: null, readerIds: [READER.id] }))).rejects.toMatchObject({ name: "AuthzError" });
    await expect(db().transaction(async (tx) => saveTerminalSettings(tx, await who("rod"), { locationId: "tml_fixture_gym", readerIds: ["tmr_not_in_account"] }))).rejects.toThrow(/not in the Stripe account/);
    await expect(db().transaction(async (tx) => saveTerminalSettings(tx, await who("rod"), { locationId: "tml_fixture_gym", readerIds: [SIM.id] }))).rejects.toThrow(/different Stripe location/);
    const saved = await db().transaction(async (tx) => saveTerminalSettings(tx, await who("rod"), { locationId: "tml_fixture_gym", readerIds: [READER.id] }));
    expect(saved).toEqual({ locationId: "tml_fixture_gym", readers: [{ id: READER.id, label: "Front desk reader" }] });
    expect((await terminalSettings(db(), ctx.orgId)).readerIds).toEqual([READER.id]);
    expect(api.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("is honest when Stripe is missing, unreachable, or no reader is chosen", async () => {
    await db().update(organizations).set({ settings: {} }).where(eq(organizations.id, ctx.orgId));
    const bill = await openBill();
    const erin = await who("erin");
    // No reader chosen.
    const api = fakeStripe();
    vi.stubGlobal("fetch", api.fn);
    expect(await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id })).toMatchObject({ ok: false, error: expect.stringMatching(/No card reader is set up/) });
    expect((await deskReaderView(db(), erin, bill.id)).readers).toEqual([]);
    // Stripe unreachable: the settings page still renders, with the reason.
    vi.stubGlobal("fetch", fakeStripe(() => "no_answer").fn);
    expect((await listReaders()).error).toMatch(/could not be reached/);
    // Stripe not configured: nothing is called.
    delete process.env.STRIPE_SECRET_KEY;
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    expect(await listReaders()).toMatchObject({ configured: false, missingEnv: ["STRIPE_SECRET_KEY"] });
    const r = await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id });
    expect(r).toMatchObject({ ok: false, notConfigured: { envVars: ["STRIPE_SECRET_KEY"] } });
    expect(f).not.toHaveBeenCalled();
    expect(api.calls).toHaveLength(0);
    expect(await attemptsOf(bill.id)).toHaveLength(0);
    // A guardian or coach cannot use the reader at all.
    await expect(startReaderPayment(db(), await who("alex"), { invoiceId: bill.id, readerId: READER.id })).rejects.toMatchObject({ name: "AuthzError" });
  });
});

describe("taking a card on the reader", () => {
  beforeEach(chooseReader);

  it("creates one card-present PaymentIntent for the bill, hands it to the reader, and pays the bill ONLY from the verified event", async () => {
    const bill = await openBill(4200);
    const erin = await who("erin");
    const api = fakeStripe();
    vi.stubGlobal("fetch", api.fn);
    const r = await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id });
    expect(r).toMatchObject({ ok: true, reused: false });
    const [a] = await attemptsOf(bill.id);
    expect(a).toMatchObject({ origin: "terminal", status: "requires_action", methodType: "card_present", terminalReaderId: READER.id, amountMinor: 4200, idempotencyKey: `terminal:${a.id}` });
    const create = api.calls.find((c) => c.path === "/v1/payment_intents")!;
    expect(Object.fromEntries(create.params)).toMatchObject({ amount: "4200", currency: "usd", "allowed_payment_method_types[0]": "card_present", capture_method: "automatic", "metadata[invoice_id]": bill.id, "metadata[attempt_id]": a.id, "metadata[origin]": "terminal" });
    expect([...create.params.keys()].some((k) => k.startsWith("payment_method_types"))).toBe(false);
    expect(create.key).toBe(`terminal:${a.id}`);
    const proc = api.calls.find((c) => c.path === `/v1/terminal/readers/${READER.id}/process_payment_intent`)!;
    expect(proc.params.get("payment_intent")).toBe(a.providerRef);
    expect(api.calls.every((c) => c.version === STRIPE_API_VERSION)).toBe(true);

    // Waiting: nothing is paid, and a second press (or a second register) reuses the same payment.
    expect((await invRow(bill.id)).status).toBe("open");
    expect(await readerPaymentView(db(), erin, a.id)).toMatchObject({ state: "waiting", slow: false, readerLabel: "Front desk reader" });
    expect((await readerPaymentView(db(), erin, a.id, new Date(Date.now() + 5 * 60_000)))!.slow).toBe(true);
    const again = await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id });
    expect(again).toMatchObject({ ok: true, reused: true, attemptId: a.id });
    expect(api.calls.filter((c) => c.path === "/v1/payment_intents")).toHaveLength(1);
    expect(await db().select().from(transactions).where(eq(transactions.invoiceId, bill.id))).toHaveLength(0);

    // A wrong amount from the provider is never granted.
    await sendStripe(piEvent("payment_intent.succeeded", { ...a, amountMinor: 100 }));
    expect((await invRow(bill.id)).status).toBe("open");
    const bill2 = await openBill(4200);
    await startReaderPayment(db(), erin, { invoiceId: bill2.id, readerId: READER.id });
    const [b] = await attemptsOf(bill2.id);
    const ok = piEvent("payment_intent.succeeded", b);
    expect((await sendStripe(ok)).body).toMatchObject({ outcome: "processed", detail: "settled" });
    expect((await sendStripe(ok)).body.outcome).toBe("duplicate");
    expect((await invRow(bill2.id)).status).toBe("paid");
    const txns = await db().select().from(transactions).where(eq(transactions.invoiceId, bill2.id));
    expect(txns).toHaveLength(1);
    expect(txns[0]).toMatchObject({ kind: "charge", status: "settled", amountMinor: 4200, methodType: "card_present", provider: "stripe", providerTxnId: b.providerRef, verification: "provider_verified" });
    expect(await readerPaymentView(db(), erin, b.id)).toMatchObject({ state: "paid" });
    // Paid bills cannot be sent to the reader again.
    await expect(startReaderPayment(db(), erin, { invoiceId: bill2.id, readerId: READER.id })).rejects.toThrow(/nothing to pay/);
  });

  it("sales tax and variants flow through unchanged: the reader is asked for subtotal + tax and the variant's stock moves once", async () => {
    const rod = await who("rod");
    const erin = await who("erin");
    await db().transaction((tx) => saveSalesTax(tx, rod, { rateBps: 700 }));
    const p = await db().transaction((tx) => createProduct(tx, rod, { name: "Sample reader tee", kind: "retail", trackInventory: true, taxable: true, version: { priceMinor: 2500, effectiveFrom: "2020-01-01" } }));
    await db().transaction((tx) => setProductTaxable(tx, rod, p.product.id, true));
    const [m] = await db().transaction((tx) => addVariants(tx, rod, { productId: p.product.id, labels: ["M"] }));
    await db().transaction((tx) => adjustStock(tx, rod, { productId: p.product.id, variantId: m.id, delta: 3, reason: "receive" }));
    const { invoice } = await db().transaction((tx) => quickSale(tx, erin, { items: [{ productId: p.product.id, variantId: m.id, quantity: 2 }], payment: { kind: "invoice" }, today: T }));
    expect(invoice).toMatchObject({ subtotalMinor: 5000, taxMinor: 350, totalMinor: 5350, status: "open" });
    const api = fakeStripe();
    vi.stubGlobal("fetch", api.fn);
    await startReaderPayment(db(), erin, { invoiceId: invoice.id, readerId: READER.id });
    expect(api.calls.find((c) => c.path === "/v1/payment_intents")!.params.get("amount")).toBe("5350");
    const [a] = await attemptsOf(invoice.id);
    await sendStripe(piEvent("payment_intent.succeeded", a));
    const paid = await invRow(invoice.id);
    // The issued bill is untouched by the payment: same subtotal, tax and total.
    expect(paid).toMatchObject({ status: "paid", subtotalMinor: 5000, taxMinor: 350, totalMinor: 5350 });
    expect(await invoiceMoney(db(), invoice.id)).toMatchObject({ settledMinor: 5350, balanceMinor: 0 });
    const moves = await db().select().from(inventoryMovements).where(and(eq(inventoryMovements.productId, p.product.id), eq(inventoryMovements.reason, "sale")));
    expect(moves.map((x) => [x.variantId, x.delta])).toEqual([[m.id, -2]]);
  });

  it("a bill waiting on the reader cannot be taken another way until the reader payment is cancelled", async () => {
    const bill = await openBill();
    const erin = await who("erin");
    vi.stubGlobal("fetch", fakeStripe().fn);
    await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id });
    const [a] = await attemptsOf(bill.id);
    const offline = () => db().transaction((tx) => recordManualPayment(tx, erin, { invoiceId: bill.id, amountMinor: 4200, method: "cash", reference: "till 1" }));
    await expect(offline()).rejects.toThrow(/waiting on the card reader/);
    await expect(startCheckout(db(), erin, { invoiceId: bill.id, provider: "stripe", appUrl: "http://localhost" })).rejects.toThrow(/waiting on the card reader/);
    expect(await db().select().from(transactions).where(eq(transactions.invoiceId, bill.id))).toHaveLength(0);
    await cancelReaderPayment(db(), erin, { attemptId: a.id });
    expect((await offline()).invoicePaid).toBe(true);
  });

  it("cancel clears the reader and cancels the PaymentIntent; a late cancel event changes nothing", async () => {
    const bill = await openBill();
    const erin = await who("erin");
    const api = fakeStripe();
    vi.stubGlobal("fetch", api.fn);
    await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id });
    const [a] = await attemptsOf(bill.id);
    expect(await cancelReaderPayment(db(), erin, { attemptId: a.id })).toMatchObject({ ok: true, message: expect.stringMatching(/Nothing was charged/) });
    expect(api.calls.map((c) => c.path)).toEqual(expect.arrayContaining([`/v1/terminal/readers/${READER.id}/cancel_action`, `/v1/payment_intents/${a.providerRef}/cancel`]));
    expect((await attemptsOf(bill.id))[0]).toMatchObject({ status: "cancelled" });
    expect(await readerPaymentView(db(), erin, a.id)).toMatchObject({ state: "cancelled" });
    expect((await sendStripe(piEvent("payment_intent.canceled", a))).body.outcome).toBe("processed");
    expect((await attemptsOf(bill.id))[0].status).toBe("cancelled");
    expect((await invRow(bill.id)).status).toBe("open");
    // The desk can start again: a new attempt and a new PaymentIntent.
    expect(await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id })).toMatchObject({ ok: true, reused: false });
    expect(await attemptsOf(bill.id)).toHaveLength(2);
  });

  it("cancel after the card was already accepted cancels nothing, and the bill still settles from the event", async () => {
    const bill = await openBill();
    const erin = await who("erin");
    vi.stubGlobal("fetch", fakeStripe().fn);
    await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id });
    const [a] = await attemptsOf(bill.id);
    vi.stubGlobal("fetch", fakeStripe((c) => (/\/cancel$/.test(c.path) ? { status: 400, body: { error: { type: "invalid_request_error", code: "payment_intent_unexpected_state", message: "You cannot cancel this PaymentIntent because it has a status of succeeded." } } } : /^\/v1\/payment_intents\/[^/]+$/.test(c.path) ? { status: 200, body: { id: a.providerRef, status: "succeeded" } } : undefined)).fn);
    expect(await cancelReaderPayment(db(), erin, { attemptId: a.id })).toMatchObject({ ok: false, message: expect.stringMatching(/already accepted/) });
    expect((await attemptsOf(bill.id))[0].status).toBe("requires_action");
    await sendStripe(piEvent("payment_intent.succeeded", a));
    expect((await invRow(bill.id)).status).toBe("paid");
  });

  it("a declined card and a reader that gives up both end the attempt, charge nothing, and close the PaymentIntent", async () => {
    const erin = await who("erin");
    vi.stubGlobal("fetch", fakeStripe().fn);
    // Declined card.
    const bill = await openBill();
    await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id });
    const [a] = await attemptsOf(bill.id);
    await sendStripe(piEvent("payment_intent.payment_failed", a, { code: "card_declined", declineCode: "generic_decline" }));
    expect((await attemptsOf(bill.id))[0]).toMatchObject({ status: "failed", failureCode: "generic_decline" });
    expect(await readerPaymentView(db(), erin, a.id)).toMatchObject({ state: "declined", message: expect.stringMatching(/Nothing was charged/) });
    expect((await invRow(bill.id)).status).toBe("open");
    const [job] = await db().select().from(jobs).where(eq(jobs.dedupeKey, `${TERMINAL_CANCEL_JOB}:${a.id}`));
    expect(job.payload).toEqual({ paymentIntentId: a.providerRef });
    const api = fakeStripe();
    vi.stubGlobal("fetch", api.fn);
    expect(await cancelFailedIntent({ paymentIntentId: a.providerRef! })).toEqual({ status: "canceled" });
    expect(api.calls.map((c) => c.path)).toEqual([`/v1/payment_intents/${a.providerRef}/cancel`]);
    // Reader timed out (nobody presented a card): reported by the reader event alone.
    const bill2 = await openBill();
    await startReaderPayment(db(), erin, { invoiceId: bill2.id, readerId: READER.id });
    const [b] = await attemptsOf(bill2.id);
    const gaveUp = { id: evtId("evt_reader"), object: "event", type: "terminal.reader.action_failed", created: Math.floor(Date.now() / 1000), livemode: false, data: { object: { ...READER, action: { type: "process_payment_intent", status: "failed", failure_code: "timed_out", failure_message: "The reader timed out waiting for a card.", process_payment_intent: { payment_intent: b.providerRef } } } } };
    expect((await sendStripe(gaveUp)).body).toMatchObject({ outcome: "processed", detail: "failed" });
    expect(await readerPaymentView(db(), erin, b.id)).toMatchObject({ state: "failed", message: expect.stringMatching(/timed out.*Nothing was charged/) });
    expect(await db().select().from(jobs).where(eq(jobs.dedupeKey, `${TERMINAL_CANCEL_JOB}:${b.id}`))).toHaveLength(1);
    // Even if a success arrived after a failure, the money is recorded and the bill settles: nothing is lost.
    await sendStripe(piEvent("payment_intent.succeeded", b));
    expect((await invRow(bill2.id)).status).toBe("paid");
  });

  it("a busy or offline reader is refused cleanly; no answer from Stripe keeps the payment waiting and cancellable", async () => {
    const erin = await who("erin");
    // Busy: Stripe refuses, the PaymentIntent is closed, nothing is left payable.
    const bill = await openBill();
    let api = fakeStripe((c) => (/process_payment_intent$/.test(c.path) ? { status: 400, body: { error: { type: "invalid_request_error", code: "terminal_reader_busy", message: "Reader is currently busy." } } } : undefined));
    vi.stubGlobal("fetch", api.fn);
    expect(await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id })).toMatchObject({ ok: false, error: expect.stringMatching(/busy with another payment\. Nothing was charged/) });
    expect((await attemptsOf(bill.id))[0]).toMatchObject({ status: "failed", failureCode: "terminal_reader_busy" });
    expect(api.calls.some((c) => /\/v1\/payment_intents\/[^/]+\/cancel$/.test(c.path))).toBe(true);
    // The PaymentIntent could not be created: nothing went to a reader.
    const bill2 = await openBill();
    api = fakeStripe((c) => (c.path === "/v1/payment_intents" ? "no_answer" : undefined));
    vi.stubGlobal("fetch", api.fn);
    expect(await startReaderPayment(db(), erin, { invoiceId: bill2.id, readerId: READER.id })).toMatchObject({ ok: false, error: expect.stringMatching(/nothing was sent to the card reader/) });
    expect(api.calls.some((c) => /process_payment_intent$/.test(c.path))).toBe(false);
    // No answer when handing over: the reader may be asking for a card, so the payment stays waiting.
    const bill3 = await openBill();
    vi.stubGlobal("fetch", fakeStripe((c) => (/process_payment_intent$/.test(c.path) ? "no_answer" : undefined)).fn);
    const r = await startReaderPayment(db(), erin, { invoiceId: bill3.id, readerId: READER.id });
    expect(r).toMatchObject({ ok: true, message: expect.stringMatching(/did not confirm/) });
    const [c3] = await attemptsOf(bill3.id);
    expect(c3).toMatchObject({ status: "requires_action", failureCode: "reader_unconfirmed" });
    await sendStripe(piEvent("payment_intent.succeeded", c3));
    expect((await invRow(bill3.id)).status).toBe("paid");
    // A reader that is not one of the chosen ones is never used.
    const bill4 = await openBill();
    expect(await startReaderPayment(db(), erin, { invoiceId: bill4.id, readerId: SIM.id })).toMatchObject({ ok: false, error: expect.stringMatching(/Choose one of the card readers/) });
  });

  it("an abandoned reader payment is closed before a new one starts, so two payments are never open for one bill", async () => {
    const bill = await openBill();
    const erin = await who("erin");
    const api = fakeStripe();
    vi.stubGlobal("fetch", api.fn);
    await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id });
    const [a] = await attemptsOf(bill.id);
    await db().update(paymentAttempts).set({ createdAt: new Date(Date.now() - 20 * 60_000) }).where(eq(paymentAttempts.id, a.id));
    expect(await startReaderPayment(db(), erin, { invoiceId: bill.id, readerId: READER.id })).toMatchObject({ ok: true, reused: false });
    const all = await attemptsOf(bill.id);
    expect(all.map((x) => x.status)).toEqual(["cancelled", "requires_action"]);
    expect(api.calls.some((c) => c.path === `/v1/payment_intents/${a.providerRef}/cancel`)).toBe(true);
  });
});
