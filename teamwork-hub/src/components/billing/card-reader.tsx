import Link from "next/link";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Callout, Card, CardBody, CardHeader, Field, NotConfigured, Select } from "@/components/ui";
import type { DeskReaderView } from "@/lib/billing/terminal";
import { formatMoney } from "@/lib/money";
import { startReaderPaymentAction } from "@/app/(app)/billing/actions";
import { ReaderStatus } from "./card-reader-status";

/**
 * "Card reader" on an open bill, for the desk. Honest states: Stripe not connected, no reader chosen,
 * ready to send, waiting for the card, and how the last try ended. The bill is paid only when Stripe
 * confirms the payment.
 */
export function CardReaderCard({ view, invoiceId, balanceMinor, currency, payable }: { view: DeskReaderView; invoiceId: string; balanceMinor: number; currency: string; payable: boolean }) {
  const latest = view.latest;
  const waiting = latest?.state === "waiting";
  if (!payable && !latest) return null;
  return (
    <Card id="card-reader">
      <CardHeader title="Card reader" kicker="At the desk" />
      <CardBody className="space-y-3">
        {latest ? <ReaderStatus initial={{ attemptId: latest.attemptId, state: latest.state, message: latest.message, slow: latest.slow }} /> : null}
        {!payable || waiting ? null : !view.configured ? (
          <NotConfigured provider="Stripe" envVars={view.missingEnv}>
            The card reader needs Stripe. Nothing can be charged on a reader until it is connected. Record an offline payment instead.
          </NotConfigured>
        ) : !view.readers.length ? (
          <Callout tone="warn" title="No card reader is set up">
            No reader has been chosen for the desk, so a card cannot be taken here yet. An owner or admin chooses the reader under{" "}
            <Link href="/settings/payments#card-reader" className="underline">
              Settings, Payments
            </Link>
            . Until then, record an offline payment or let the family pay online.
          </Callout>
        ) : (
          <ActionForm action={startReaderPaymentAction} className="space-y-3">
            <input type="hidden" name="invoiceId" value={invoiceId} />
            {view.readers.length > 1 ? (
              <Field label="Reader" htmlFor="readerId" required>
                <Select id="readerId" name="readerId" required defaultValue={view.readers[0].id}>
                  {view.readers.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <input type="hidden" name="readerId" value={view.readers[0].id} />
            )}
            <p className="text-xs text-ink-2">
              Sends {formatMoney(balanceMinor, currency)} (the full balance, sales tax included) to {view.readers.length > 1 ? "the chosen reader" : view.readers[0].label}. The bill is marked paid only when Stripe confirms the card payment.
            </p>
            <SubmitButton className="min-h-11" pendingText="Sending to the reader…">
              {latest ? "Try again on the card reader" : `Take ${formatMoney(balanceMinor, currency)} on the card reader`}
            </SubmitButton>
          </ActionForm>
        )}
      </CardBody>
    </Card>
  );
}
