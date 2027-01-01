import Link from "next/link";
import { db } from "@/db";
import { ActionForm, SubmitButton } from "@/components/forms";
import { PersonPicker } from "@/components/person-lookup";
import { Pager } from "@/components/pager";
import { Badge, Card, CardBody, CardHeader, EmptyState, Field, Input, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { isBillingStaff } from "@/lib/billing/access";
import { listCatalog } from "@/lib/billing/catalog";
import { searchInvoices } from "@/lib/billing/queries";
import { formatMoney } from "@/lib/money";
import { fmtDate, todayLocal } from "@/lib/time";
import { createInvoiceAction } from "../actions";
import { BillingTabs, InvoiceStatus, Money, requireBillingViewer } from "../_components";
import { Segmented } from "@/components/profile/studio";
import { FamilyBills } from "../_family";

export const metadata = { title: "Invoices" };

const FILTERS = ["all", "open", "past_due", "paid", "draft", "void", "uncollectible"];

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<{ status?: string; q?: string; page?: string; athlete?: string }> }) {
  const v = await requireBillingViewer();
  const { status = "all", q = "", page, athlete } = await searchParams;
  const staff = isBillingStaff(v);
  if (!staff) return <FamilyBills v={v} />;
  const today = todayLocal();
  const athleteId = athlete && /^[0-9a-f-]{36}$/i.test(athlete) ? athlete : undefined;
  const list = await searchInvoices(db, v, { status, q, page, athleteId });
  const { rows, totals } = list;
  const query = new URLSearchParams({ ...(status !== "all" ? { status } : {}), ...(q ? { q } : {}), ...(athleteId ? { athlete: athleteId } : {}) }).toString();
  return (
    <>
      <PageHeader kicker="Billing" title={staff ? "Invoices" : "Invoices & receipts"} />
      <BillingTabs current="invoices" staff={staff} />
      <section aria-label="Invoice ledger" className="min-w-0 overflow-hidden rounded-md border border-edge bg-surface shadow-[0_1px_3px_rgb(16_24_40/0.06)]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-edge bg-th px-3 py-2.5 sm:px-4">
          <Segmented
            label="Filter invoices"
            items={FILTERS.map((f) => ({ href: `/billing/invoices?${new URLSearchParams({ ...(f === "all" ? {} : { status: f }), ...(athleteId ? { athlete: athleteId } : {}) })}`.replace(/\?$/, ""), label: f.replace("_", " "), current: status === f }))}
          />
          <form action="/billing/invoices" className="flex min-w-0 flex-1 items-center gap-2 sm:max-w-sm">
            {status !== "all" ? <input type="hidden" name="status" value={status} /> : null}
            {athleteId ? <input type="hidden" name="athlete" value={athleteId} /> : null}
            <label htmlFor="list-q" className="sr-only">
              Search invoices
            </label>
            <Input id="list-q" name="q" type="search" defaultValue={q} placeholder="Payer, athlete or number" className="h-9" />
            <button type="submit" className="h-9 shrink-0 rounded-md border border-edge bg-surface px-3 text-sm font-semibold hover:bg-surface-2">
              Search
            </button>
          </form>
          {athleteId ? (
            <Link href="/billing/invoices" className="text-sm font-semibold text-brand underline">
              One family only. Show everyone
            </Link>
          ) : null}
          <p className="text-xs text-ink-2">
            <strong className="tabular">{list.total.toLocaleString("en-US")}</strong> invoice{list.total === 1 ? "" : "s"}
          </p>
        </div>
        <div>
          {rows.length === 0 ? (
            <div className="p-4">
              <EmptyState title={q ? `Nothing found for "${q}"` : "No invoices"} />
            </div>
          ) : (
            <Table caption="Invoices" className="[&_table]:min-w-[720px]">
              <thead>
                <tr>
                  <Th>Number</Th>
                  {staff ? <Th>Payer</Th> : null}
                  <Th>Due</Th>
                  <Th>Status</Th>
                  <Th align="right">Total</Th>
                  <Th align="right">Settled</Th>
                  <Th align="right">Pending</Th>
                  <Th align="right">Balance</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.invoice.id}>
                    <Td>
                      <Link className="font-medium hover:underline" href={`/billing/invoices/${r.invoice.id}`}>{r.invoice.number}</Link>
                      {r.invoice.isDemo ? <Badge className="ml-1" variant="yellow">DEMO</Badge> : null}
                      <div className="text-xs text-ink-3">{r.invoice.source.replaceAll("_", " ")}</div>
                    </Td>
                    {staff ? <Td>{r.payerName}</Td> : null}
                    <Td>{fmtDate(r.invoice.dueDate)}</Td>
                    <Td><InvoiceStatus status={r.invoice.status} dueDate={r.invoice.dueDate} today={today} /></Td>
                    <Td align="right"><Money minor={r.invoice.totalMinor} currency={r.invoice.currency} /></Td>
                    <Td align="right"><Money minor={r.money.settledMinor} currency={r.invoice.currency} /></Td>
                    <Td align="right">{r.money.pendingMinor ? <span className="text-warn"><Money minor={r.money.pendingMinor} /></span> : "—"}</Td>
                    <Td align="right" className="font-semibold"><Money minor={r.invoice.status === "void" ? 0 : r.money.balanceMinor} currency={r.invoice.currency} /></Td>
                  </tr>
                ))}
              </tbody>
              {totals ? (
                <tfoot>
                  <tr className="bg-th font-bold">
                    <th scope="row" colSpan={staff ? 4 : 3} className="border-t-2 border-edge px-3 py-2 text-left text-xs uppercase tracking-wide">
                      Totals · {totals.count.toLocaleString("en-US")} invoices (void excluded)
                    </th>
                    {[totals.totalMinor, totals.settledMinor, totals.pendingMinor, totals.balanceMinor].map((m, i) => (
                      <td key={i} className="border-t-2 border-edge px-3 py-2 text-right whitespace-nowrap">
                        <Money minor={m} currency={totals.currency} />
                      </td>
                    ))}
                  </tr>
                </tfoot>
              ) : null}
            </Table>
          )}
          <Pager p={list} href={`/billing/invoices${query ? `?${query}` : ""}`} noun="invoices" />
        </div>
      </section>
      {staff ? <NewInvoice orgId={v.orgId} today={today} /> : null}
    </>
  );
}

async function NewInvoice({ orgId, today }: { orgId: string; today: string }) {
  const catalog = await listCatalog(db, orgId, today);
  const sellable = catalog.filter((c) => c.product.active && c.current && c.product.kind !== "recurring_membership");
  return (
    <Card className="mt-6" id="new">
      <CardHeader title="New manual invoice" kicker="Staff" />
      <CardBody>
        <ActionForm action={createInvoiceAction} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3 [&>*]:min-w-0">
            <Field label="Payer account" htmlFor="payerAccountId" required>
              <PersonPicker id="payerAccountId" name="payerAccountId" kind="payers" required placeholder="Parent, account or athlete name" />
            </Field>
            <Field label="Due date" htmlFor="dueDate" hint="Defaults to the org's due-days setting">
              <Input id="dueDate" name="dueDate" type="date" />
            </Field>
            <Field label="Invoice discount ($)" htmlFor="discount" hint="Optional, e.g. 10.00. Spread across the lines in proportion; sales tax, where a retail product is marked taxable, is added on the discounted price.">
              <Input id="discount" name="discount" inputMode="decimal" placeholder="0.00" />
            </Field>
          </div>
          <fieldset className="space-y-3">
            <legend className="text-sm font-semibold">Lines — pick a catalog product (price comes from its current version) or type a custom line</legend>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="grid gap-2 rounded-lg border border-edge p-3 sm:grid-cols-12">
                <Field label={`Product ${i + 1}`} htmlFor={`line${i}Product`} className="sm:col-span-3">
                  <Select id={`line${i}Product`} name={`line${i}Product`} defaultValue="">
                    <option value="">— custom line —</option>
                    {sellable.map((c) => <option key={c.product.id} value={c.product.id}>{c.product.name} ({formatMoney(c.current!.priceMinor)})</option>)}
                  </Select>
                </Field>
                <Field label="Description" htmlFor={`line${i}Desc`} className="sm:col-span-3">
                  <Input id={`line${i}Desc`} name={`line${i}Desc`} placeholder="Custom description" />
                </Field>
                <Field label="Amount ($)" htmlFor={`line${i}Amount`} className="sm:col-span-2">
                  <Input id={`line${i}Amount`} name={`line${i}Amount`} inputMode="decimal" placeholder="custom only" />
                </Field>
                <Field label="Qty" htmlFor={`line${i}Qty`} className="sm:col-span-1">
                  <Input id={`line${i}Qty`} name={`line${i}Qty`} type="number" min={1} defaultValue={1} />
                </Field>
                <Field label="Athlete (for credits)" htmlFor={`line${i}Athlete`} className="sm:col-span-3">
                  <PersonPicker id={`line${i}Athlete`} name={`line${i}Athlete`} kind="athletes" />
                </Field>
              </div>
            ))}
          </fieldset>
          <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
            <Field label="Memo" htmlFor="memo"><Input id="memo" name="memo" /></Field>
            <label className="flex items-center gap-2 self-end text-sm"><input type="checkbox" name="draft" /> Save as draft (not visible as due until issued)</label>
          </div>
          <SubmitButton pendingText="Creating…">Create invoice</SubmitButton>
        </ActionForm>
      </CardBody>
    </Card>
  );
}
