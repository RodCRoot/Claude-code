/**
 * Card reader at the front desk (Stripe Terminal, server-driven).
 *
 * The desk picks "Card reader" for an open bill. The hub creates a card-present PaymentIntent for the
 * bill's exact balance (sales tax and variants are already on the bill), hands it to the reader the
 * owner chose in settings, and shows "waiting for the reader". The bill is marked paid ONLY when the
 * verified `payment_intent.succeeded` event arrives: never from the browser, and never from the answer
 * to the API call. Cancel clears the reader and cancels the PaymentIntent.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { DB, Tx } from "@/db";
import { invoices, memberships, organizations, paymentAttempts, payerAccounts } from "@/db/schema";
import { audit } from "@/lib/audit";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { enqueue } from "@/lib/jobs";
import { formatMoney } from "@/lib/money";
import { ProviderNotConfiguredError } from "@/lib/payments";
import { stripeAdapter } from "@/lib/payments/stripe";
import { outcomeUnknown, StripeError } from "@/lib/payments/stripe-http";
import { cancelIntent, cancelReaderAction, createCardPresentIntent, fetchIntentStatus, fetchLocations, fetchReaders, processOnReader, type TerminalLocation, type TerminalReader } from "@/lib/payments/stripe-terminal";
import { UserError } from "./errors";
import { invoiceMoney } from "./invoices";
import { actorOf } from "./util";

export const TERMINAL_CANCEL_JOB = "billing.terminal_cancel_intent";
/** After this long without a card the screen says so and asks staff to cancel or keep waiting. */
export const READER_SLOW_AFTER_MS = 2 * 60_000;
/** An unfinished reader payment older than this is cancelled when the desk starts again. */
const READER_ABANDON_AFTER_MS = 10 * 60_000;
const WAITING = ["created", "requires_action", "processing"] as const;

export type ChosenReader = { id: string; label: string };
export type TerminalSettings = { locationId: string | null; readers: ChosenReader[] };

export function terminalSettingsOf(settings: Record<string, unknown> | null | undefined): TerminalSettings {
  const raw = (settings?.terminal ?? null) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return { locationId: null, readers: [] };
  const readers = (Array.isArray(raw.readers) ? raw.readers : [])
    .filter((r): r is { id: string; label?: unknown } => !!r && typeof r === "object" && typeof (r as { id?: unknown }).id === "string")
    .map((r) => ({ id: r.id, label: typeof r.label === "string" && r.label ? r.label : r.id }));
  return { locationId: typeof raw.locationId === "string" && raw.locationId ? raw.locationId : null, readers };
}

export async function terminalSettings(tx: Tx, orgId: string): Promise<TerminalSettings & { readerIds: string[] }> {
  const [o] = await tx.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, orgId));
  const s = terminalSettingsOf(o?.settings);
  return { ...s, readerIds: s.readers.map((r) => r.id) };
}

export type ReaderListing = { configured: boolean; missingEnv: string[]; readers: TerminalReader[]; locations: TerminalLocation[]; error: string | null };

/** Readers and locations as the Stripe account has them. Never throws: a page that shows them must still render. */
export async function listReaders(): Promise<ReaderListing> {
  if (!stripeAdapter.isConfigured()) return { configured: false, missingEnv: stripeAdapter.missingEnv(), readers: [], locations: [], error: null };
  try {
    const [readers, locations] = await Promise.all([fetchReaders(), fetchLocations()]);
    return { configured: true, missingEnv: [], readers, locations, error: null };
  } catch (e) {
    return { configured: true, missingEnv: [], readers: [], locations: [], error: e instanceof StripeError && e.status === null ? "Stripe could not be reached just now, so the readers cannot be listed. Try again in a moment." : `Stripe did not list the readers: ${(e as Error).message.slice(0, 200)}` };
  }
}

/**
 * Owner / admin: remember which location and readers the desk uses. Every reader must exist in the
 * Stripe account and belong to the chosen location; nothing is created or changed at Stripe.
 */
export async function saveTerminalSettings(tx: Tx, v: Viewer, input: { locationId: string | null; readerIds: string[] }, known?: TerminalReader[]) {
  assertCan(v, "settings.manage");
  const ids = [...new Set(input.readerIds.filter(Boolean))];
  const account = known ?? (ids.length ? await fetchReaders() : []);
  const chosen: ChosenReader[] = [];
  for (const id of ids) {
    const r = account.find((x) => x.id === id);
    if (!r) throw new UserError("One of the chosen readers is not in the Stripe account any more. Reload the page and choose again.");
    if (input.locationId && r.locationId !== input.locationId) throw new UserError(`${r.label} belongs to a different Stripe location than the one chosen.`);
    chosen.push({ id: r.id, label: r.label });
  }
  const [o] = await tx.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, v.orgId)).for("update");
  const before = terminalSettingsOf(o?.settings);
  const after: TerminalSettings = { locationId: input.locationId || (chosen.length ? (account.find((x) => x.id === chosen[0].id)?.locationId ?? null) : null), readers: chosen };
  await tx.update(organizations).set({ settings: { ...(o?.settings ?? {}), terminal: after } }).where(eq(organizations.id, v.orgId));
  await audit(tx, actorOf(v), "billing.terminal.settings", "org", v.orgId, {
    summary: chosen.length ? `Card readers at the desk: ${chosen.map((r) => r.label).join(", ")}` : "No card reader is chosen for the desk",
    before,
    after,
  });
  return after;
}

export type ReaderPaymentOutcome =
  | { ok: true; attemptId: string; reused: boolean; message: string }
  | { ok: false; error: string; notConfigured?: { envVars: string[] } };

/**
 * Send an open bill's balance to a card reader. Creates at most one in-flight reader payment per bill
 * (a second press returns the first), with an idempotency key from the local attempt.
 */
export async function startReaderPayment(db: DB, v: Viewer, input: { invoiceId: string; readerId: string }): Promise<ReaderPaymentOutcome> {
  assertCan(v, "billing.manage");
  if (!stripeAdapter.isConfigured()) {
    return { ok: false, error: "Stripe is not configured, so the card reader cannot be used. Nothing was charged. Record an offline payment instead.", notConfigured: { envVars: stripeAdapter.missingEnv() } };
  }
  const settings = await terminalSettings(db, v.orgId);
  const reader = settings.readers.find((r) => r.id === input.readerId);
  if (!reader) return { ok: false, error: settings.readers.length ? "Choose one of the card readers set up for the desk." : "No card reader is set up for the desk yet. An owner or admin chooses it under Settings, Payments." };

  // An abandoned reader payment for this bill is closed first, so two PaymentIntents can never both be payable.
  const [stale] = await db
    .select()
    .from(paymentAttempts)
    .where(and(eq(paymentAttempts.invoiceId, input.invoiceId), eq(paymentAttempts.orgId, v.orgId), eq(paymentAttempts.origin, "terminal"), inArray(paymentAttempts.status, [...WAITING])))
    .orderBy(desc(paymentAttempts.createdAt))
    .limit(1);
  if (stale && stale.createdAt.getTime() < Date.now() - READER_ABANDON_AFTER_MS) {
    const c = await cancelReaderPayment(db, v, { attemptId: stale.id });
    if (!c.ok) return { ok: false, error: `An earlier card reader payment for this bill is still open and could not be closed: ${c.message}` };
  }

  const prep = await db.transaction(async (tx) => {
    const [inv] = await tx.select().from(invoices).where(and(eq(invoices.id, input.invoiceId), eq(invoices.orgId, v.orgId))).for("update");
    if (!inv) throw new UserError("Bill not found.");
    if (inv.status !== "open") throw new UserError(`This bill is ${inv.status}; there is nothing to pay.`);
    if (inv.membershipId) {
      const [m] = await tx.select({ bp: memberships.billingProvider }).from(memberships).where(eq(memberships.id, inv.membershipId));
      if (m?.bp === "external_zenplanner") throw new UserError("This membership is billed by Zen Planner until cutover.");
    }
    const money = await invoiceMoney(tx, inv.id);
    if (money.pendingMinor > 0) throw new UserError("A payment for this bill is still processing. It is not charged again while that is in flight.");
    if (money.balanceMinor <= 0) throw new UserError("Nothing is due on this bill.");
    const open = await tx.select().from(paymentAttempts).where(and(eq(paymentAttempts.invoiceId, inv.id), inArray(paymentAttempts.status, [...WAITING, "pending"])));
    const mine = open.find((a) => a.origin === "terminal");
    if (mine) return { reuse: mine };
    if (open.some((a) => a.origin === "autopay")) throw new UserError("An automatic charge for this bill is in flight. Wait for it to finish before taking a card at the desk.");
    const [payer] = await tx.select({ refs: payerAccounts.providerRefs }).from(payerAccounts).where(eq(payerAccounts.id, inv.payerAccountId));
    const id = randomUUID();
    const [attempt] = await tx
      .insert(paymentAttempts)
      .values({ id, orgId: inv.orgId, invoiceId: inv.id, provider: "stripe", amountMinor: money.balanceMinor, currency: inv.currency, methodType: "card_present", status: "created", idempotencyKey: `terminal:${id}`, origin: "terminal", terminalReaderId: reader.id, createdBy: v.userId })
      .returning();
    await audit(tx, actorOf(v), "billing.terminal.start", "payment_attempt", attempt.id, { summary: `Card reader payment for ${inv.number}: ${formatMoney(money.balanceMinor, inv.currency)} sent to ${reader.label}` });
    return { attempt, inv, customerId: payer?.refs?.stripeCustomerId ?? null };
  });
  if ("reuse" in prep && prep.reuse) return { ok: true, attemptId: prep.reuse.id, reused: true, message: "This bill is already waiting on the card reader." };
  const { attempt, inv, customerId } = prep as { attempt: typeof paymentAttempts.$inferSelect; inv: typeof invoices.$inferSelect; customerId: string | null };

  let intentId: string;
  try {
    const pi = await createCardPresentIntent({ attemptId: attempt.id, invoiceId: inv.id, invoiceNumber: inv.number, amountMinor: attempt.amountMinor, currency: attempt.currency, providerCustomerId: customerId, idempotencyKey: attempt.idempotencyKey });
    intentId = pi.id;
    await db.update(paymentAttempts).set({ providerRef: pi.id, updatedAt: new Date() }).where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "created")));
  } catch (e) {
    // Nothing has been handed to a reader, so no card can have been charged, whatever happened to this request.
    await db.update(paymentAttempts).set({ status: "failed", failureCode: "reader_error", failureMessage: (e as Error).message.slice(0, 500), updatedAt: new Date() }).where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "created")));
    if (e instanceof ProviderNotConfiguredError) return { ok: false, error: e.message, notConfigured: { envVars: e.envVars } };
    return { ok: false, error: "Stripe did not accept the payment request, so nothing was sent to the card reader and nothing was charged. Try again or record an offline payment." };
  }
  try {
    await processOnReader({ readerId: reader.id, paymentIntentId: intentId, idempotencyKey: `terminal-process:${attempt.id}` });
  } catch (e) {
    if (!outcomeUnknown(e)) {
      // Stripe refused to give the reader this payment (busy, offline, unknown reader): close it so it can never be paid.
      await cancelIntent(intentId).catch(() => undefined);
      const code = e instanceof StripeError ? (e.code ?? "reader_refused") : "reader_refused";
      await db.update(paymentAttempts).set({ status: "failed", failureCode: code, failureMessage: (e as Error).message.slice(0, 500), updatedAt: new Date() }).where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "created")));
      return { ok: false, error: `${readerRefusal(code, reader.label)} Nothing was charged.` };
    }
    // No answer: the reader may or may not be asking for a card. Stay in "waiting" so a card that is
    // presented still settles the bill, and let staff cancel.
    await db.update(paymentAttempts).set({ status: "requires_action", failureCode: "reader_unconfirmed", failureMessage: "Stripe did not confirm that the reader received this payment.", updatedAt: new Date() }).where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "created")));
    return { ok: true, attemptId: attempt.id, reused: false, message: `Stripe did not confirm that ${reader.label} received the payment. Look at the reader: if it is asking for a card, carry on; otherwise press Cancel and start again.` };
  }
  await db.update(paymentAttempts).set({ status: "requires_action", updatedAt: new Date() }).where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "created")));
  return { ok: true, attemptId: attempt.id, reused: false, message: `Sent to ${reader.label}. Ask the customer to tap, insert or swipe their card.` };
}

function readerRefusal(code: string, label: string) {
  if (code === "terminal_reader_busy") return `${label} is busy with another payment.`;
  if (code === "terminal_reader_offline") return `${label} is offline. Check that it is switched on and connected.`;
  if (code === "terminal_reader_timeout") return `${label} did not respond in time.`;
  return `Stripe could not hand the payment to ${label}.`;
}

export type CancelOutcome = { ok: boolean; message: string };

/**
 * Stop a reader payment: clear the reader's screen, then cancel the PaymentIntent so it can never be
 * paid later. If the card was already accepted, nothing is cancelled and the bill settles from the event.
 */
export async function cancelReaderPayment(db: DB, v: Viewer, input: { attemptId: string }): Promise<CancelOutcome> {
  assertCan(v, "billing.manage");
  const [a] = await db.select().from(paymentAttempts).where(and(eq(paymentAttempts.id, input.attemptId), eq(paymentAttempts.orgId, v.orgId), eq(paymentAttempts.origin, "terminal")));
  if (!a) throw new UserError("Card reader payment not found.");
  if (!(WAITING as readonly string[]).includes(a.status)) return { ok: true, message: a.status === "succeeded" ? "This payment already went through." : "This card reader payment is already closed." };
  if (a.terminalReaderId) {
    // "No action in progress" and similar refusals are fine: the goal is a reader that is not asking for this card.
    await cancelReaderAction(a.terminalReaderId).catch(() => undefined);
  }
  if (a.providerRef) {
    try {
      await cancelIntent(a.providerRef);
    } catch (e) {
      if (outcomeUnknown(e)) return { ok: false, message: "Stripe did not answer, so it is not known whether the payment was cancelled. Press Cancel again in a moment." };
      // Stripe refuses to cancel a PaymentIntent that is already paid (or already cancelled).
      const status = await fetchIntentStatus(a.providerRef).catch(() => null);
      if (status === "succeeded" || status === "processing") return { ok: false, message: "The card was already accepted. The bill will show as paid as soon as Stripe confirms it." };
      if (status !== "canceled") return { ok: false, message: "Stripe refused to cancel this payment. Check the reader and the Stripe dashboard." };
    }
  }
  const moved = await db.transaction(async (tx) => {
    const upd = await tx
      .update(paymentAttempts)
      .set({ status: "cancelled", failureCode: "cancelled_at_desk", failureMessage: null, lastEventAt: new Date(), updatedAt: new Date() })
      .where(and(eq(paymentAttempts.id, a.id), inArray(paymentAttempts.status, [...WAITING])))
      .returning({ id: paymentAttempts.id });
    if (upd.length) await audit(tx, actorOf(v), "billing.terminal.cancel", "payment_attempt", a.id, { summary: "Card reader payment cancelled at the desk. Nothing was charged." });
    return upd.length > 0;
  });
  return { ok: true, message: moved ? "Cancelled. Nothing was charged." : "This card reader payment is already closed." };
}

/** Queue the cancellation of a reader PaymentIntent whose attempt failed (declined card, reader gave up). */
export async function scheduleIntentCancel(tx: Tx, attempt: { id: string; orgId: string; providerRef: string | null }) {
  if (!attempt.providerRef) return;
  await enqueue(tx, { type: TERMINAL_CANCEL_JOB, orgId: attempt.orgId, payload: { paymentIntentId: attempt.providerRef }, dedupeKey: `${TERMINAL_CANCEL_JOB}:${attempt.id}` });
}

/** Job: make sure a failed reader payment's PaymentIntent cannot be paid later. Safe to repeat. */
export async function cancelFailedIntent(input: { paymentIntentId: string }): Promise<{ status: string | null }> {
  try {
    return { status: await cancelIntent(input.paymentIntentId) };
  } catch (e) {
    if (outcomeUnknown(e)) throw e; // let the queue retry
    return { status: await fetchIntentStatus(input.paymentIntentId).catch(() => null) };
  }
}

export type ReaderPaymentState = "waiting" | "paid" | "declined" | "cancelled" | "failed";
export type ReaderPaymentView = {
  attemptId: string;
  invoiceId: string;
  state: ReaderPaymentState;
  readerLabel: string;
  amountMinor: number;
  currency: string;
  /** Plain words for the desk. */
  message: string;
  /** Waiting for longer than a customer normally takes: suggest cancelling. */
  slow: boolean;
  startedAt: Date;
};

const DECLINE_CODES = new Set(["card_declined", "generic_decline", "insufficient_funds", "expired_card", "incorrect_cvc", "lost_card", "stolen_card", "processing_error", "do_not_honor"]);

function viewOf(a: typeof paymentAttempts.$inferSelect, invoiceStatus: string, readers: ChosenReader[], now: Date): ReaderPaymentView {
  const label = readers.find((r) => r.id === a.terminalReaderId)?.label ?? "the card reader";
  const amount = formatMoney(a.amountMinor, a.currency);
  let state: ReaderPaymentState;
  let message: string;
  if (a.status === "succeeded") {
    state = "paid";
    message = invoiceStatus === "paid" ? `Paid. Stripe confirmed ${amount} on ${label}.` : `Stripe confirmed ${amount} on ${label}.`;
  } else if ((WAITING as readonly string[]).includes(a.status)) {
    state = "waiting";
    message = a.failureCode === "reader_unconfirmed" ? `Stripe did not confirm that ${label} received this payment. If the reader is not asking for a card, cancel and start again.` : `Waiting for the card on ${label}: ${amount}. The bill is marked paid only when Stripe confirms the payment.`;
  } else if (a.status === "cancelled" || a.failureCode === "canceled" || a.failureCode === "cancelled_at_desk") {
    state = "cancelled";
    message = "Cancelled. Nothing was charged.";
  } else if (a.failureCode && DECLINE_CODES.has(a.failureCode)) {
    state = "declined";
    message = `The card was declined${a.failureMessage ? ` (${a.failureMessage.replace(/\.$/, "")})` : ""}. Nothing was charged. Start again to try another card.`;
  } else {
    state = "failed";
    message = `The reader did not complete this payment${a.failureMessage ? ` (${a.failureMessage.replace(/\.$/, "")})` : ""}. Nothing was charged. Start again or record an offline payment.`;
  }
  return { attemptId: a.id, invoiceId: a.invoiceId, state, readerLabel: label, amountMinor: a.amountMinor, currency: a.currency, message, slow: state === "waiting" && now.getTime() - a.createdAt.getTime() > READER_SLOW_AFTER_MS, startedAt: a.createdAt };
}

/** State of one reader payment, for the waiting screen. Read-only; reports only what verified events and the desk's own actions recorded. */
export async function readerPaymentView(tx: Tx, v: Viewer, attemptId: string, now = new Date()): Promise<ReaderPaymentView | null> {
  assertCan(v, "billing.manage");
  const [row] = await tx
    .select({ a: paymentAttempts, status: invoices.status })
    .from(paymentAttempts)
    .innerJoin(invoices, eq(invoices.id, paymentAttempts.invoiceId))
    .where(and(eq(paymentAttempts.id, attemptId), eq(paymentAttempts.orgId, v.orgId), eq(paymentAttempts.origin, "terminal")));
  if (!row) return null;
  return viewOf(row.a, row.status, (await terminalSettings(tx, v.orgId)).readers, now);
}

export type DeskReaderView = {
  configured: boolean;
  missingEnv: string[];
  readers: ChosenReader[];
  /** The most recent reader payment for this bill, if any. */
  latest: ReaderPaymentView | null;
};

/** What the "Card reader" card on a bill shows: honest setup state, the readers to pick from, and the latest reader payment. */
export async function deskReaderView(tx: Tx, v: Viewer, invoiceId: string, now = new Date()): Promise<DeskReaderView> {
  assertCan(v, "billing.manage");
  const settings = await terminalSettings(tx, v.orgId);
  const [row] = await tx
    .select({ a: paymentAttempts, status: invoices.status })
    .from(paymentAttempts)
    .innerJoin(invoices, eq(invoices.id, paymentAttempts.invoiceId))
    .where(and(eq(paymentAttempts.invoiceId, invoiceId), eq(paymentAttempts.orgId, v.orgId), eq(paymentAttempts.origin, "terminal")))
    .orderBy(desc(paymentAttempts.createdAt))
    .limit(1);
  return { configured: stripeAdapter.isConfigured(), missingEnv: stripeAdapter.missingEnv(), readers: settings.readers, latest: row ? viewOf(row.a, row.status, settings.readers, now) : null };
}
