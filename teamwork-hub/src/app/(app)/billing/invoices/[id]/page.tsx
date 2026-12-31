import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/db";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, ButtonLink, Callout, Card, CardBody, CardHeader, Field, Input, NotConfigured, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { ChargeNowPanel } from "@/components/billing/charge-now";
import { can } from "@/lib/authz/policy";
import { chargeNowView } from "@/lib/billing/autopay";
import { deskReaderView, type DeskReaderView } from "@/lib/billing/terminal";
import { CardReaderCard } from "@/components/billing/card-reader";
import { MANUAL_METHODS } from "@/lib/billing/invoices";
import { invoiceDetail } from "@/lib/billing/queries";
import { formatRate } from "@/lib/billing/tax";
import { formatMoney } from "@/lib/money";
import { providerStatuses } from "@/lib/payments";
import { fmt, fmtDate, todayLocal } from "@/lib/time";
import { issueInvoiceAction, recordPaymentAction, refundAction, startCheckoutAction, uncollectibleAction, voidInvoiceAction } from "../../actions";
import { BillingTabs, InvoiceStatus, METHOD_LABEL, Money, PROVIDER_LABEL, requireBillingViewer, TxnStatus, VerificationBadge } from "../../_components";

export const metadata = { title: "Invoice" };

export default async function InvoicePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ checkout?: string; attempt?: string; charge?: string; reader?: string }> }) {
  const v = await requireBillingViewer();
  const { id } = await params;
  const sp = await searchParams;
  const d = await invoiceDetail(db, v, id).catch(() => null);
  if (!d || (!d.staff && d.invoice.status === "draft")) notFound();
  const { invoice: inv, money } = d;
  const today = todayLocal();
  const providers = providerStatuses().filter((p) => p.name !== "manual");
  const latest = d.attempts[0];
  const returned = sp.checkout === "returned";
  const noun = d.staff ? "invoice" : "bill";
  const chargeNow = await chargeNowView(db, v, inv.id);
  const reader = d.staff && can(v, "billing.manage") ? await deskReaderView(db, v, inv.id) : null;
  const readerWaiting = reader?.latest?.state === "waiting";
  const canPayOnline = d.canPay && inv.status === "open" && money.balanceMinor > 0 && money.pendingMinor === 0 && !readerWaiting;
  return (
    <>
      <PageHeader
        kicker={`${d.staff ? "Invoice" : "Bill"} · ${d.payer.name}`}
        title={inv.number}
        description={inv.memo ?? undefined}
        actions={
          <>
            <InvoiceStatus status={inv.status} dueDate={inv.dueDate} today={today} />
            <ButtonLink href={`/billing/invoices/${inv.id}/receipt`} variant="secondary" size="sm">{inv.status === "paid" ? "Receipt" : d.staff ? "Printable invoice" : "Print bill"}</ButtonLink>
          </>
        }
      />
      <BillingTabs current="invoices" staff={d.staff} />

      {returned && inv.status !== "paid" ? (
        <Callout tone="info" title="We're confirming your payment" className="mb-4">
          {latest?.status === "processing" || money.pendingMinor > 0
            ? "Your bank payment is processing. Bank (ACH) payments can take a few business days; we'll mark this bill paid when the provider confirms it."
            : latest?.status === "failed"
              ? "The provider reported a problem with this payment. Nothing was charged by us; please try again or contact the front desk."
              : "Thanks! We update this bill only after the payment provider confirms the payment to us directly. This usually takes a moment. Refresh to check."}
        </Callout>
      ) : null}
      {returned && inv.status === "paid" ? <Callout tone="ok" title="Payment confirmed" className="mb-4">The provider confirmed your payment. A receipt is available.</Callout> : null}
      {sp.reader === "problem" && reader?.latest?.state !== "waiting" && inv.status === "open" ? (
        <Callout tone="warn" title="The sale is recorded, but it was not sent to the card reader" className="mb-4">
          Nothing was charged. This bill is open: see Card reader below for the reason, or take payment another way.
        </Callout>
      ) : null}
      {sp.checkout === "cancelled" ? <Callout tone="warn" className="mb-4">Checkout was cancelled. Nothing was charged.</Callout> : null}

      <div className="grid gap-6 lg:grid-cols-3 [&>*]:min-w-0">
        <Card className="lg:col-span-2">
          <CardHeader title={d.staff ? "Lines" : "Bill details"} />
          <CardBody>
            <Table caption={d.staff ? "Invoice lines" : "Bill details"}>
              <thead><tr><Th>Description</Th><Th>{d.staff ? "Athlete" : "Family member"}</Th><Th align="right">Qty</Th><Th align="right">Unit</Th><Th align="right">Amount</Th></tr></thead>
              <tbody>
                {d.lines.map(({ line, athleteFirst, athleteLast }) => (
                  <tr key={line.id}>
                    <Td>
                      {line.description}
                      {line.taxable ? <div className="text-xs text-ink-3">Taxable{line.taxMinor ? <> · sales tax <Money minor={line.taxMinor} currency={inv.currency} /></> : null}</div> : null}
                      {line.entitlement?.credits ? <div className="text-xs text-ink-3">Grants {line.entitlement.credits * line.quantity} credit(s) when paid</div> : null}
                      {line.entitlement?.unlimitedUntil ? <div className="text-xs text-ink-3">Unlimited through {fmtDate(line.entitlement.unlimitedUntil)}</div> : null}
                    </Td>
                    <Td>{athleteFirst ? `${athleteFirst} ${athleteLast}` : "—"}</Td>
                    <Td align="right">{line.quantity}</Td>
                    <Td align="right"><Money minor={line.unitAmountMinor} currency={inv.currency} /></Td>
                    <Td align="right"><Money minor={line.amountMinor} currency={inv.currency} /></Td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <dl className="ml-auto mt-3 grid max-w-xs grid-cols-2 gap-y-1 text-sm">
              <dt className="text-ink-3">Subtotal</dt><dd className="text-right"><Money minor={inv.subtotalMinor} currency={inv.currency} /></dd>
              {inv.discountMinor - d.familyCreditMinor > 0 ? (<><dt className="text-ink-3">Discount</dt><dd className="text-right">−<Money minor={inv.discountMinor - d.familyCreditMinor} currency={inv.currency} /></dd></>) : null}
              {d.familyCreditMinor > 0 ? (<><dt className="text-ink-3">Family rate credit</dt><dd className="text-right">−<Money minor={d.familyCreditMinor} currency={inv.currency} /></dd></>) : null}
              {inv.taxRateBps != null ? (<><dt className="text-ink-3" data-testid="tax-label">{d.taxLabel} ({formatRate(inv.taxRateBps)}) on <Money minor={inv.taxableMinor} currency={inv.currency} /></dt><dd className="text-right" data-testid="tax-amount"><Money minor={inv.taxMinor} currency={inv.currency} /></dd></>) : null}
              <dt className="font-semibold">Total</dt><dd className="text-right font-semibold"><Money minor={inv.totalMinor} currency={inv.currency} /></dd>
              <dt className="text-ink-3">Paid (settled)</dt><dd className="text-right text-ok"><Money minor={money.settledMinor} currency={inv.currency} /></dd>
              {money.pendingMinor ? (<><dt className="text-ink-3">Pending (not settled)</dt><dd className="text-right text-warn"><Money minor={money.pendingMinor} currency={inv.currency} /></dd></>) : null}
              {money.refundedMinor ? (<><dt className="text-ink-3">Refunded</dt><dd className="text-right"><Money minor={money.refundedMinor} currency={inv.currency} /></dd></>) : null}
              {d.taxRefundedMinor ? (<><dt className="text-ink-3">…of which sales tax</dt><dd className="text-right"><Money minor={d.taxRefundedMinor} currency={inv.currency} /></dd></>) : null}
              <dt className="font-semibold">Balance due</dt><dd className="text-right font-semibold"><Money minor={inv.status === "void" ? 0 : money.balanceMinor} currency={inv.currency} /></dd>
            </dl>
            <p className="mt-2 text-xs text-ink-3">
              Issued {fmt(inv.issuedAt)} · Due {fmtDate(inv.dueDate)}
              {inv.periodStart ? ` · Period ${fmtDate(inv.periodStart)} – ${fmtDate(inv.periodEnd)}` : ""}
              {inv.membershipId ? <> · <Link className="underline" href={`/billing/memberships/${inv.membershipId}`}>membership</Link></> : null}
            </p>
          </CardBody>
        </Card>

        <Card id="pay">
          <CardHeader title={d.staff ? "Pay" : "Pay Now"} />
          <CardBody className="space-y-3">
            {inv.status !== "open" ? (
              <p className="text-sm text-ink-3">This {noun} is {inv.status}. Nothing to pay.</p>
            ) : !d.canPay ? (
              <Callout tone="info">You can view this {noun} but you are not authorized to pay it.</Callout>
            ) : money.pendingMinor > 0 ? (
              <Callout tone="info" title={latest?.methodType === "us_bank_account" ? "Pending bank payment" : "Payment processing"}>{latest?.methodType === "us_bank_account" ? <>A bank payment of {formatMoney(money.pendingMinor)} was started. Bank payments take a few business days. This {noun} is not paid until the bank confirms it.</> : <>A payment of {formatMoney(money.pendingMinor)} is in flight. We&apos;ll update this {noun} when the provider confirms it.</>}</Callout>
            ) : readerWaiting ? (
              <Callout tone="info" title="Waiting on the card reader">This {noun} was sent to the card reader. Cancel it under Card reader below before taking payment another way.</Callout>
            ) : canPayOnline ? (
              <>
                <p className="text-sm">Pay <strong><Money minor={money.balanceMinor} currency={inv.currency} /></strong> securely on the provider&apos;s hosted page. We never see your card or bank numbers.</p>
                {providers.map((p) =>
                  p.configured && p.name === "venmo" ? (
                    inv.currency === "USD" ? (
                      <div key={p.name}>
                        <ButtonLink href={`/billing/invoices/${inv.id}/venmo`} variant="secondary" className="w-full">{d.staff ? "Pay" : "Pay Now"} with Venmo</ButtonLink>
                        <p className="mt-1 text-xs text-ink-3">Venmo: US buyers, USD, Venmo app required. One-time payments only.</p>
                      </div>
                    ) : null
                  ) : p.configured ? (
                    <ActionForm key={p.name} action={startCheckoutAction}>
                      <input type="hidden" name="invoiceId" value={inv.id} />
                      <input type="hidden" name="provider" value={p.name} />
                      <SubmitButton className="w-full" variant={p.name === "stripe" ? "primary" : "secondary"} pendingText="Opening checkout…">
                        {d.staff ? "Pay" : "Pay Now"} with {PROVIDER_LABEL[p.name]}
                      </SubmitButton>
                      {p.name === "venmo" ? <p className="mt-1 text-xs text-ink-3">Venmo: US buyers, USD, Venmo app required. One-time payments only.</p> : null}
                    </ActionForm>
                  ) : null,
                )}
                {providers.some((p) => !p.configured) ? (
                  <NotConfigured provider={providers.filter((p) => !p.configured).map((p) => PROVIDER_LABEL[p.name]).join(", ")} envVars={[...new Set(providers.filter((p) => !p.configured).flatMap((p) => p.missing))]}>
                    Online payment through these providers isn&apos;t available yet. You can still pay at the front desk (cash, check, or other offline methods recorded by staff).
                  </NotConfigured>
                ) : null}
              </>
            ) : null}
            {chargeNow ? <ChargeNowPanel c={chargeNow} confirming={sp.charge === "1"} staff={d.staff} /> : null}
          </CardBody>
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader title="Payments & refunds" />
        <CardBody>
          {d.transactions.length === 0 ? (
            <p className="text-sm text-ink-3">No payments recorded.</p>
          ) : (
            <Table caption="Payments">
              <thead><tr><Th>When</Th><Th>Kind</Th><Th>Method</Th><Th>Status</Th><Th>Verification</Th>{d.staff ? <Th>Reference / recorded by</Th> : null}<Th align="right">Amount</Th></tr></thead>
              <tbody>
                {d.transactions.map(({ t, recorder }) => (
                  <tr key={t.id}>
                    <Td>{fmt(t.occurredAt)}</Td>
                    <Td>{t.kind.replaceAll("_", " ")}</Td>
                    <Td>{PROVIDER_LABEL[t.provider]} · {METHOD_LABEL[t.methodType ?? ""] ?? t.methodType ?? "—"}</Td>
                    <Td><TxnStatus status={t.status} /></Td>
                    <Td><VerificationBadge verification={t.verification} /></Td>
                    {d.staff ? <Td className="text-xs">{t.manualReference ?? t.providerTxnId ?? "—"}{recorder ? ` · ${recorder}` : ""}</Td> : null}
                    <Td align="right"><Money minor={t.amountMinor} currency={t.currency} /></Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {d.refunds.length ? (
            <ul className="mt-4 space-y-1 text-sm">
              {d.refunds.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-2">
                  <Badge variant={r.status === "succeeded" ? "green" : r.status === "blocked_config" || r.status === "failed" ? "red" : "yellow"}>refund {r.status.replace("_", " ")}</Badge>
                  <Money minor={r.amountMinor} currency={r.currency} />
                  {r.taxMinor ? <span className="text-xs text-ink-2">includes <Money minor={r.taxMinor} currency={r.currency} /> sales tax</span> : null}
                  <span className="text-xs text-ink-3">{r.reason}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {d.staff && d.attempts.length ? (
            <details className="mt-4 text-sm">
              <summary className="cursor-pointer font-medium">Checkout attempts ({d.attempts.length})</summary>
              <ul className="mt-2 space-y-1">
                {d.attempts.map((a) => (
                  <li key={a.id} className="text-xs">
                    {fmt(a.createdAt)} · {PROVIDER_LABEL[a.provider]} · {a.status} · {formatMoney(a.amountMinor)} {a.failureCode ? `· ${a.failureCode}: ${a.failureMessage ?? ""}` : ""}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </CardBody>
      </Card>

      {d.staff ? <StaffTools d={d} canManage={can(v, "billing.manage")} canRefund={can(v, "billing.refund")} reader={reader} /> : null}
    </>
  );
}

function StaffTools({ d, canManage, canRefund, reader }: { d: NonNullable<Awaited<ReturnType<typeof invoiceDetail>>>; canManage: boolean; canRefund: boolean; reader: DeskReaderView | null }) {
  const inv = d.invoice;
  const refundable = d.transactions.filter(({ t }) => (t.kind === "charge" || t.kind === "manual_payment") && t.status === "settled");
  return (
    <div className="mt-6 grid gap-6 lg:grid-cols-2 [&>*]:min-w-0">
      {canManage && reader ? (
        <CardReaderCard view={reader} invoiceId={inv.id} balanceMinor={d.money.balanceMinor} currency={inv.currency} payable={inv.status === "open" && d.money.balanceMinor > 0 && d.money.pendingMinor === 0} />
      ) : null}
      {canManage && inv.status === "open" && d.money.balanceMinor > 0 && d.money.pendingMinor === 0 && reader?.latest?.state !== "waiting" ? (
        <Card>
          <CardHeader title="Record offline payment" kicker="Staff attested" />
          <CardBody>
            <ActionForm action={recordPaymentAction} className="space-y-3" resetOnSuccess>
              <input type="hidden" name="invoiceId" value={inv.id} />
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Amount ($)" htmlFor="amount" required><Input id="amount" name="amount" inputMode="decimal" required defaultValue={(d.money.balanceMinor / 100).toFixed(2)} /></Field>
                <Field label="Method" htmlFor="method" required>
                  <Select id="method" name="method" required>{MANUAL_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</Select>
                </Field>
              </div>
              <Field label="Reference" htmlFor="reference" required hint="Check #, receipt #, or Venmo/Zelle note. A screenshot or QR code is never provider verification.">
                <Input id="reference" name="reference" required />
              </Field>
              <Field label="Notes" htmlFor="notes"><Input id="notes" name="notes" /></Field>
              <SubmitButton pendingText="Recording…">Record payment</SubmitButton>
            </ActionForm>
          </CardBody>
        </Card>
      ) : null}
      {!canRefund && refundable.length ? <p className="text-sm text-ink-3">Need to refund this? An owner or admin can do it from this page.</p> : null}
      {canRefund && refundable.length ? (
        <Card>
          <CardHeader title="Refund" kicker="Owner/admin" />
          <CardBody>
            <ActionForm action={refundAction} className="space-y-3">
              <Field label="Payment" htmlFor="transactionId" required>
                <Select id="transactionId" name="transactionId" required>
                  {refundable.map(({ t }) => <option key={t.id} value={t.id}>{PROVIDER_LABEL[t.provider]} {formatMoney(t.amountMinor)} · {fmtDate(t.occurredAt.toISOString().slice(0, 10))}</option>)}
                </Select>
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Amount ($)" htmlFor="ramount" required><Input id="ramount" name="amount" inputMode="decimal" required /></Field>
                <Field label="Reason" htmlFor="reason" required><Input id="reason" name="reason" required /></Field>
              </div>
              {inv.taxMinor > 0 ? (
                <Field label="Refund is for" htmlFor="rline" hint="This bill carries sales tax. The tax share of the refund is worked out from this choice and recorded with the refund.">
                  <Select id="rline" name="invoiceLineId" defaultValue="">
                    <option value="">Whole bill (tax in proportion to the amount)</option>
                    {d.lines.map(({ line }) => (
                      <option key={line.id} value={line.id}>
                        {line.description}: up to {formatMoney(line.amountMinor - line.discountMinor + line.taxMinor, inv.currency)}{line.taxMinor ? ` including ${formatMoney(line.taxMinor, inv.currency)} tax` : " (no tax)"}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="offline" /> Refunded offline (cash/check) — record as staff attested</label>
              <Field label="Offline reference" htmlFor="rref" hint="Required for offline refunds"><Input id="rref" name="reference" /></Field>
              <p className="text-xs text-ink-3">Provider refunds are sent with an idempotency key; if the provider isn&apos;t configured the refund is recorded as blocked and nothing is sent. Credits are not auto-revoked — a review task is created.</p>
              <SubmitButton variant="danger" pendingText="Submitting…" confirm="Submit this refund?">Refund</SubmitButton>
            </ActionForm>
          </CardBody>
        </Card>
      ) : null}
      {canManage && inv.status !== "paid" && inv.status !== "void" ? (
        <Card>
          <CardHeader title="Invoice actions" />
          <CardBody className="space-y-4">
            {inv.status === "draft" ? (
              <ActionForm action={issueInvoiceAction}>
                <input type="hidden" name="invoiceId" value={inv.id} />
                <SubmitButton>Issue invoice</SubmitButton>
              </ActionForm>
            ) : null}
            <ActionForm action={voidInvoiceAction} className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="invoiceId" value={inv.id} />
              <Field label="Void reason" htmlFor="voidReason" className="min-w-48 flex-1"><Input id="voidReason" name="reason" required /></Field>
              <SubmitButton variant="outline" confirm="Void this invoice?">Void</SubmitButton>
            </ActionForm>
            {inv.status === "open" ? (
              <ActionForm action={uncollectibleAction} className="flex flex-wrap items-end gap-2">
                <input type="hidden" name="invoiceId" value={inv.id} />
                <Field label="Uncollectible reason" htmlFor="ucReason" className="min-w-48 flex-1"><Input id="ucReason" name="reason" required /></Field>
                <SubmitButton variant="outline">Mark uncollectible</SubmitButton>
              </ActionForm>
            ) : null}
          </CardBody>
        </Card>
      ) : null}
    </div>
  );
}
