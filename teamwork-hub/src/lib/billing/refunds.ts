import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DB, Tx } from "@/db";
import { refunds, transactions } from "@/db/schema";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { audit } from "@/lib/audit";
import { UserError } from "./errors";
import { enqueue } from "@/lib/jobs";
import { getProvider, ProviderNotConfiguredError } from "@/lib/payments";
import type { RefundResult } from "@/lib/payments/provider";
import { outcomeUnknown } from "@/lib/payments/stripe-http";
import { refundTaxMinor } from "./sales-tax";
import { billingTask } from "./tasks";
import { actorOf, assertMinor, int } from "./util";

/** Amount still refundable on a settled charge (counts requested/pending/succeeded refunds). */
export async function refundableMinor(tx: Tx, chargeId: string, chargeAmount: number) {
  const [r] = await tx
    .select({ s: sql<string>`coalesce(sum(${refunds.amountMinor}),0)::bigint` })
    .from(refunds)
    .where(and(eq(refunds.transactionId, chargeId), inArray(refunds.status, ["requested", "pending", "succeeded"])));
  return chargeAmount - int(r?.s);
}

/** unknown = the provider did not answer; the request stays `requested` and is asked again with the same key. */
export type RefundOutcome = { status: "succeeded" | "pending" | "blocked_config" | "failed" | "unknown"; refundId: string; message: string };

export const REFUND_RESUME_JOB = "billing.refund_resume";
/** Waits before each automatic re-ask (minutes). */
const RESUME_BACKOFF_MIN = [5, 15, 30, 60, 120, 240, 480, 720];
const UNKNOWN_MESSAGE =
  "The provider did not answer, so it is not known yet whether the refund was made. It is asked again automatically with the same reference and cannot be refunded twice. No other refund can be started on this payment until this clears.";

/**
 * Refund a settled payment.
 * - Manual/offline payments (or `offline: true`): recorded as a staff_attested refund with a required reference.
 * - Provider payments: sent through the adapter with an idempotency key; when the provider is not
 *   configured the refund is recorded as blocked_config and NOTHING is sent. The money entry is only
 *   written when the provider's verified refund webhook arrives.
 * Credits are never auto-revoked; a staff review task is created.
 *
 * A timeout, network error, 429 or 5xx does not mean nothing was refunded. The request then stays
 * `requested`, blocks any other provider refund of the same payment, and is asked again (look up by our
 * refund id, then repeat with the same idempotency key). Only a refusal the provider sent marks it failed.
 */
export async function requestRefund(
  db: DB,
  v: Viewer,
  input: { transactionId: string; amountMinor: number; reason: string; offline?: boolean; reference?: string | null; /** The bill line being refunded; omit for the whole bill in proportion. */ invoiceLineId?: string | null },
): Promise<RefundOutcome> {
  assertCan(v, "billing.refund");
  assertMinor(input.amountMinor);
  if (input.amountMinor <= 0) throw new UserError("Refund amount must be greater than $0.");
  if (!input.reason.trim()) throw new UserError("A refund reason is required.");

  const prep = await db.transaction(async (tx) => {
    const [charge] = await tx
      .select()
      .from(transactions)
      .where(and(eq(transactions.id, input.transactionId), eq(transactions.orgId, v.orgId)))
      .for("update");
    if (!charge || !["charge", "manual_payment"].includes(charge.kind)) throw new UserError("Payment not found.");
    if (charge.status !== "settled") throw new UserError("Only settled payments can be refunded.");
    const refundable = await refundableMinor(tx, charge.id, charge.amountMinor);
    if (input.amountMinor > refundable) throw new UserError(`At most ${refundable} cents can still be refunded on this payment.`);
    const offline = charge.provider === "manual" || input.offline;
    const refundId = randomUUID();
    // Sales tax given back with this refund (0 when the bill carried none). Recorded on the refund row.
    const invoiceLineId = input.invoiceLineId || null;
    const taxMinor = await refundTaxMinor(tx, { invoiceId: charge.invoiceId, amountMinor: input.amountMinor, invoiceLineId });
    const taxNote = taxMinor > 0 ? `, of which ${taxMinor} is sales tax` : "";

    if (offline) {
      const reference = (input.reference ?? "").trim();
      if (!reference) throw new UserError("Offline refunds need a reference (check #, cash receipt #…).", { reference: "Required" });
      await tx.insert(refunds).values({
        id: refundId,
        orgId: v.orgId,
        transactionId: charge.id,
        amountMinor: input.amountMinor,
        currency: charge.currency,
        status: "succeeded",
        reason: input.reason.trim(),
        requestedBy: v.userId,
        idempotencyKey: `refund:${refundId}`,
        taxMinor,
        invoiceLineId,
      });
      const [rt] = await tx
        .insert(transactions)
        .values({
          orgId: v.orgId,
          payerAccountId: charge.payerAccountId,
          invoiceId: charge.invoiceId,
          kind: "refund",
          status: "settled",
          amountMinor: -input.amountMinor,
          currency: charge.currency,
          provider: "manual",
          methodType: "offline_refund",
          settledAt: new Date(),
          recordedBy: v.userId,
          manualReference: reference,
          verification: "staff_attested",
          notes: `refund-of:${charge.id}`,
          isDemo: charge.isDemo,
        })
        .returning();
      await reviewTask(tx, v.orgId, charge.invoiceId, rt.id);
      await audit(tx, actorOf(v), "billing.refund.manual", "refund", refundId, { summary: `Offline refund ${input.amountMinor}${taxNote} (staff attested, ref ${reference}): ${input.reason}`, after: { amountMinor: input.amountMinor, taxMinor, invoiceLineId } });
      return { done: { status: "succeeded" as const, refundId, message: "Offline refund recorded (staff attested)." } };
    }

    const adapter = getProvider(charge.provider);
    if (!adapter.isConfigured()) {
      const why = `${adapter.capabilities().label} is not configured (${adapter.missingEnv().join(", ")}). Nothing was sent. Refund in the provider dashboard once connected, or record an offline refund.`;
      await tx.insert(refunds).values({
        id: refundId,
        orgId: v.orgId,
        transactionId: charge.id,
        amountMinor: input.amountMinor,
        currency: charge.currency,
        status: "blocked_config",
        reason: `${input.reason.trim()} — ${why}`,
        requestedBy: v.userId,
        idempotencyKey: `refund:${refundId}`,
        taxMinor,
        invoiceLineId,
      });
      await audit(tx, actorOf(v), "billing.refund.blocked_config", "refund", refundId, { summary: why });
      return { done: { status: "blocked_config" as const, refundId, message: why } };
    }
    if (!charge.providerTxnId) throw new UserError("This payment has no provider reference to refund against.");
    // `requested` = sent (or being sent) with no answer recorded. A second request would get a new
    // idempotency key and could refund twice, so it has to wait for the first one to resolve.
    const [unresolved] = await tx.select({ id: refunds.id }).from(refunds).where(and(eq(refunds.transactionId, charge.id), eq(refunds.status, "requested"))).limit(1);
    if (unresolved) throw new UserError("An earlier refund request for this payment has not been confirmed by the provider yet. It is being checked automatically; another refund can be started once it clears.");
    await tx.insert(refunds).values({
      id: refundId,
      orgId: v.orgId,
      transactionId: charge.id,
      amountMinor: input.amountMinor,
      currency: charge.currency,
      status: "requested",
      reason: input.reason.trim(),
      requestedBy: v.userId,
      idempotencyKey: `refund:${refundId}`,
      taxMinor,
      invoiceLineId,
    });
    await audit(tx, actorOf(v), "billing.refund.request", "refund", refundId, { summary: `Refund ${input.amountMinor}${taxNote} requested via ${charge.provider}: ${input.reason}`, after: { amountMinor: input.amountMinor, taxMinor, invoiceLineId } });
    return { send: { refundId, charge } };
  });

  if ("done" in prep && prep.done) return prep.done;
  const { refundId, charge } = (prep as { send: { refundId: string; charge: typeof transactions.$inferSelect } }).send;
  return sendRefund(db, { refundId, charge, amountMinor: input.amountMinor, reason: input.reason, resumeCount: 0, lookUpFirst: false });
}

type Charge = typeof transactions.$inferSelect;

/** Send (or ask again about) one provider refund and record what the provider answered. */
async function sendRefund(db: DB, r: { refundId: string; charge: Charge; amountMinor: number; reason: string; resumeCount: number; lookUpFirst: boolean }): Promise<RefundOutcome> {
  const { refundId, charge } = r;
  const adapter = getProvider(charge.provider);
  try {
    let res: RefundResult | null = r.lookUpFirst && adapter.findRefund ? await adapter.findRefund({ providerTxnId: charge.providerTxnId!, refundId }) : null;
    res ??= await adapter.refund({
      providerTxnId: charge.providerTxnId!,
      amountMinor: r.amountMinor,
      currency: charge.currency,
      idempotencyKey: `refund:${refundId}`,
      reason: r.reason,
      refundId,
    });
    // Money is recorded when the verified refund webhook arrives; this is just the request status.
    // (That webhook may already have closed the request: only a still-open one is moved.)
    await db
      .update(refunds)
      .set({ status: res.status === "failed" ? "failed" : "pending", providerRefundId: res.providerRefundId })
      .where(and(eq(refunds.id, refundId), eq(refunds.status, "requested")));
    return res.status === "failed"
      ? { status: "failed", refundId, message: "The provider reported that this refund failed. Nothing was refunded." }
      : { status: "pending", refundId, message: "Refund submitted to the provider; it will show as refunded when the provider confirms." };
  } catch (e) {
    const message = (e as Error).message;
    if (outcomeUnknown(e)) {
      const wait = RESUME_BACKOFF_MIN[r.resumeCount];
      await db.transaction(async (tx) => {
        if (wait != null) {
          await enqueue(tx, {
            type: REFUND_RESUME_JOB,
            orgId: charge.orgId,
            payload: { refundId, resumeCount: r.resumeCount + 1 },
            dedupeKey: `${REFUND_RESUME_JOB}:${refundId}:${r.resumeCount + 1}`,
            runAt: new Date(Date.now() + wait * 60_000),
          });
        }
        await billingTask(tx, charge.orgId, {
          title: wait != null ? "A refund request got no answer from the payment provider" : "A refund request still has no answer after repeated checks",
          description:
            wait != null
              ? `It is not known yet whether the refund of ${r.amountMinor} cents was made (${message.slice(0, 200)}). It is asked again automatically with the same reference, so it cannot be refunded twice. Do not refund this payment another way until this clears.`
              : "Automatic checks have stopped. Look for the refund in the provider dashboard before doing anything else with this payment.",
          relatedType: "invoice",
          relatedId: charge.invoiceId,
          dedupeKey: `refund-unknown:${refundId}:${wait != null ? "first" : "stopped"}`,
          priority: "high",
        });
      });
      return { status: "unknown", refundId, message: UNKNOWN_MESSAGE };
    }
    const blocked = e instanceof ProviderNotConfiguredError;
    await db
      .update(refunds)
      .set({ status: blocked ? "blocked_config" : "failed", reason: `${r.reason} — ${message}`.slice(0, 1000) })
      .where(and(eq(refunds.id, refundId), eq(refunds.status, "requested")));
    return { status: blocked ? "blocked_config" : "failed", refundId, message };
  }
}

/** Job: ask again about a refund request the provider never answered. A no-op once it has been resolved. */
export async function resumeRefund(db: DB, input: { refundId: string; resumeCount?: number }): Promise<RefundOutcome | { status: "resolved"; refundId: string }> {
  const [row] = await db.select().from(refunds).where(eq(refunds.id, input.refundId));
  if (!row || row.status !== "requested") return { status: "resolved", refundId: input.refundId };
  const [charge] = await db.select().from(transactions).where(eq(transactions.id, row.transactionId));
  if (!charge?.providerTxnId) return { status: "resolved", refundId: input.refundId };
  return sendRefund(db, { refundId: row.id, charge, amountMinor: row.amountMinor, reason: row.reason ?? "", resumeCount: input.resumeCount ?? 0, lookUpFirst: true });
}

async function reviewTask(tx: Tx, orgId: string, invoiceId: string | null, txnId: string) {
  await billingTask(tx, orgId, {
    title: "Review entitlements after refund",
    description: "Credits are NOT auto-revoked on refund (some may already be used). Review the athlete's credits/membership and adjust if appropriate.",
    relatedType: "invoice",
    relatedId: invoiceId,
    dedupeKey: `refund-review:${txnId}`,
  });
}
