import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Tx } from "@/db";
import {
  athletes,
  invoiceLines,
  invoices,
  membershipEvents,
  memberships,
  paymentAttempts,
  payerAccounts,
  payerAuthorizations,
  payerBeneficiaries,
  paymentMethods,
  people,
  products,
  productVersions,
  refunds,
  transactions,
  users,
} from "@/db/schema";
import { AuthzError, type Viewer } from "@/lib/authz/policy";
import { creditSummary } from "@/lib/credits";
import { pageWindow } from "@/lib/paging";
import { todayLocal } from "@/lib/time";
import { inScope, isBillingStaff, loadInvoiceForViewer, payablePayerIds, viewablePayerIds } from "./access";
import { invoiceMoney, invoiceMoneyMany } from "./invoices";
import { holdsFor, periodPrice } from "./memberships";
import { int } from "./util";

function payerFilter(scope: string[] | "all", col: Parameters<typeof inArray>[0]): SQL {
  if (scope === "all") return sql`true`;
  if (!scope.length) return sql`false`;
  return inArray(col, scope);
}

export async function listInvoices(tx: Tx, v: Viewer, f: { status?: string; payerAccountId?: string; limit?: number } = {}) {
  const scope = await viewablePayerIds(tx, v);
  const rows = await tx
    .select({ invoice: invoices, payerName: payerAccounts.name })
    .from(invoices)
    .innerJoin(payerAccounts, eq(payerAccounts.id, invoices.payerAccountId))
    .where(
      and(
        eq(invoices.orgId, v.orgId),
        payerFilter(scope, invoices.payerAccountId),
        // Drafts are internal until issued.
        isBillingStaff(v) ? sql`true` : sql`${invoices.status} <> 'draft'`,
        f.status && f.status !== "all" ? (f.status === "past_due" ? sql`${invoices.status} = 'open' and ${invoices.dueDate} < ${todayLocal()}::date` : eq(invoices.status, f.status as "open")) : sql`true`,
        f.payerAccountId ? eq(invoices.payerAccountId, f.payerAccountId) : sql`true`,
      ),
    )
    .orderBy(desc(invoices.createdAt))
    .limit(f.limit ?? 200);
  const money = await invoiceMoneyMany(tx, rows.map((r) => r.invoice.id));
  return rows.map((r) => ({ ...r, money: money[r.invoice.id] }));
}

/** Words of a search box as one condition: every word must appear in one of the columns. */
const everyWord = (q: string, cols: SQL[]) =>
  sql.join(
    q.trim().split(/\s+/).slice(0, 6).map((w) => sql`(${sql.join(cols.map((c) => sql`${c} ilike ${`%${w.replace(/[\\%_]/g, "\\$&")}%`}`), sql` or `)})`),
    sql` and `,
  );

/**
 * The staff bill list: newest due date first, one page at a time, with totals over every match (not
 * just the page). Search covers the bill number, the paying account and the athletes on the bill.
 */
export async function searchInvoices(tx: Tx, v: Viewer, f: { status?: string; q?: string; /** Every bill on an account that pays for this athlete. */ athleteId?: string; page?: string | number; size?: number } = {}) {
  if (!isBillingStaff(v)) throw new AuthzError();
  const q = f.q?.trim();
  const where = and(
    eq(invoices.orgId, v.orgId),
    f.status && f.status !== "all" ? (f.status === "past_due" ? sql`${invoices.status} = 'open' and ${invoices.dueDate} < ${todayLocal()}` : eq(invoices.status, f.status as "open")) : sql`true`,
    f.athleteId ? sql`exists (select 1 from payer_beneficiaries pb where pb.payer_account_id = ${invoices.payerAccountId} and pb.athlete_id = ${f.athleteId})` : sql`true`,
    q
      ? sql`(${everyWord(q, [sql`${invoices.number}`, sql`${payerAccounts.name}`])} or exists (
          select 1 from invoice_lines il join athletes a on a.id = il.athlete_id join people p on p.id = a.person_id
          where il.invoice_id = ${invoices.id} and ${everyWord(q, [sql`p.first_name`, sql`p.last_name`])}))`
      : sql`true`,
  );
  const all = await tx
    .select({ id: invoices.id, status: invoices.status, currency: invoices.currency, totalMinor: invoices.totalMinor })
    .from(invoices)
    .innerJoin(payerAccounts, eq(payerAccounts.id, invoices.payerAccountId))
    .where(where)
    .orderBy(sql`coalesce(${invoices.dueDate}, ${invoices.createdAt}::date) desc`, desc(invoices.createdAt), asc(invoices.id));
  const window = pageWindow(all.length, f.page, f.size ?? 50);
  const ids = all.slice(window.offset, window.offset + (f.size ?? 50)).map((r) => r.id);
  const money = await invoiceMoneyMany(tx, all.map((r) => r.id));
  const found = ids.length ? await tx.select({ invoice: invoices, payerName: payerAccounts.name }).from(invoices).innerJoin(payerAccounts, eq(payerAccounts.id, invoices.payerAccountId)).where(inArray(invoices.id, ids)) : [];
  const byId = new Map(found.map((r) => [r.invoice.id, r]));
  const live = all.filter((r) => r.status !== "void");
  const currencies = [...new Set(all.map((r) => r.currency))];
  return {
    ...window,
    rows: ids.map((id) => ({ ...byId.get(id)!, money: money[id] })),
    /** null when the matches mix currencies. */
    totals:
      currencies.length === 1
        ? {
            currency: currencies[0],
            count: live.length,
            totalMinor: live.reduce((n, r) => n + r.totalMinor, 0),
            settledMinor: live.reduce((n, r) => n + money[r.id].settledMinor, 0),
            pendingMinor: live.reduce((n, r) => n + money[r.id].pendingMinor, 0),
            balanceMinor: live.reduce((n, r) => n + money[r.id].balanceMinor, 0),
          }
        : null,
  };
}

export async function invoiceDetail(tx: Tx, v: Viewer, invoiceId: string) {
  const inv = await loadInvoiceForViewer(tx, v, invoiceId);
  const staff = isBillingStaff(v);
  const [payer] = await tx.select().from(payerAccounts).where(eq(payerAccounts.id, inv.payerAccountId));
  const lines = await tx
    .select({ line: invoiceLines, athleteFirst: people.firstName, athleteLast: people.lastName })
    .from(invoiceLines)
    .leftJoin(athletes, eq(athletes.id, invoiceLines.athleteId))
    .leftJoin(people, eq(people.id, athletes.personId))
    .where(eq(invoiceLines.invoiceId, inv.id));
  const txns = await tx
    .select({ t: transactions, recorder: users.displayName })
    .from(transactions)
    .leftJoin(users, eq(users.id, transactions.recordedBy))
    .where(eq(transactions.invoiceId, inv.id))
    .orderBy(asc(transactions.occurredAt));
  const attempts = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, inv.id)).orderBy(desc(paymentAttempts.createdAt));
  const refundRows = txns.length
    ? await tx.select().from(refunds).where(inArray(refunds.transactionId, txns.map((x) => x.t.id))).orderBy(desc(refunds.createdAt))
    : [];
  const money = await invoiceMoney(tx, inv.id);
  const canPay = inScope(await payablePayerIds(tx, v), inv.payerAccountId);
  const { siblingCreditOnInvoices } = await import("./family-credit");
  const { salesTaxSettings } = await import("./sales-tax");
  return {
    invoice: inv,
    /** Label for the tax row (the rate shown is the one stored on the bill, not today's). */
    taxLabel: (await salesTaxSettings(tx, inv.orgId)).label,
    /** Sales tax given back by refunds that went through. */
    taxRefundedMinor: refundRows.filter((r) => r.status === "succeeded").reduce((s, r) => s + r.taxMinor, 0),
    /** Part of the discount that is a family rate (sibling) credit; shown as its own row. */
    familyCreditMinor: (await siblingCreditOnInvoices(tx, inv.orgId, [inv.id]))[inv.id] ?? 0,
    payer,
    lines,
    // Families see their payments but not staff notes/recorders.
    transactions: staff ? txns : txns.map((x) => ({ t: { ...x.t, notes: null }, recorder: null })),
    attempts,
    refunds: refundRows,
    money,
    canPay,
    staff,
  };
}

export async function listMemberships(tx: Tx, v: Viewer, f: { status?: string; id?: string; q?: string; athleteId?: string } = {}) {
  const scope = await viewablePayerIds(tx, v);
  return tx
    .select({
      m: memberships,
      first: people.firstName,
      last: people.lastName,
      productName: products.name,
      version: productVersions.version,
      priceMinor: productVersions.priceMinor,
      currency: productVersions.currency,
      interval: productVersions.interval,
      unlimited: productVersions.unlimited,
      credits: productVersions.creditsPerPeriod,
      payerName: payerAccounts.name,
    })
    .from(memberships)
    .innerJoin(athletes, eq(athletes.id, memberships.athleteId))
    .innerJoin(people, eq(people.id, athletes.personId))
    .innerJoin(productVersions, eq(productVersions.id, memberships.productVersionId))
    .innerJoin(products, eq(products.id, productVersions.productId))
    .leftJoin(payerAccounts, eq(payerAccounts.id, memberships.payerAccountId))
    .where(
      and(
        eq(memberships.orgId, v.orgId),
        scope === "all" ? sql`true` : payerFilter(scope, memberships.payerAccountId),
        f.status && f.status !== "all" ? eq(memberships.status, f.status as "active") : sql`true`,
        f.id ? eq(memberships.id, f.id) : sql`true`,
        f.athleteId ? eq(memberships.athleteId, f.athleteId) : undefined,
        f.q?.trim() ? everyWord(f.q, [sql`${people.firstName}`, sql`${people.lastName}`, sql`${products.name}`, sql`coalesce(${payerAccounts.name}, '')`]) : sql`true`,
      ),
    )
    .orderBy(asc(people.lastName), asc(people.firstName));
}

export async function membershipDetail(tx: Tx, v: Viewer, id: string) {
  const [row] = await listMemberships(tx, v, { id });
  if (!row) throw new AuthzError();
  const events = await tx
    .select({ e: membershipEvents, actor: users.displayName })
    .from(membershipEvents)
    .leftJoin(users, eq(users.id, membershipEvents.actorUserId))
    .where(eq(membershipEvents.membershipId, id))
    .orderBy(desc(membershipEvents.createdAt));
  const holds = await holdsFor(tx, id);
  const invs = await tx.select().from(invoices).where(eq(invoices.membershipId, id)).orderBy(desc(invoices.periodStart));
  const money = await invoiceMoneyMany(tx, invs.map((i) => i.id));
  const [version] = await tx.select().from(productVersions).where(eq(productVersions.id, row.m.productVersionId));
  const credits = await creditSummary(tx, row.m.athleteId);
  return { ...row, events, holds, invoices: invs.map((i) => ({ invoice: i, money: money[i.id] })), version, credits };
}

/** Payer accounts the viewer can see, with their own permission flags (for the family portal). */
export async function myPayerAccounts(tx: Tx, v: Viewer) {
  if (!v.personId) return [];
  const rows = await tx
    .select({ payer: payerAccounts, auth: payerAuthorizations })
    .from(payerAuthorizations)
    .innerJoin(payerAccounts, eq(payerAccounts.id, payerAuthorizations.payerAccountId))
    .where(and(eq(payerAuthorizations.personId, v.personId), eq(payerAccounts.orgId, v.orgId), eq(payerAuthorizations.canViewInvoices, true)));
  const out = [];
  for (const r of rows) {
    const bens = await tx
      .select({ athleteId: athletes.id, first: people.firstName, last: people.lastName })
      .from(payerBeneficiaries)
      .innerJoin(athletes, eq(athletes.id, payerBeneficiaries.athleteId))
      .innerJoin(people, eq(people.id, athletes.personId))
      .where(eq(payerBeneficiaries.payerAccountId, r.payer.id));
    const credits = [];
    for (const b of bens) credits.push({ ...b, summary: await creditSummary(tx, b.athleteId) });
    out.push({ payer: r.payer, canPay: r.auth.canPay, athletes: credits });
  }
  return out;
}

export async function staffOverview(tx: Tx, orgId: string, today: string) {
  const inv = await tx.execute(sql`
    select
      count(*) filter (where i.status = 'open')::int as open_count,
      count(*) filter (where i.status = 'open' and i.due_date < ${today})::int as past_due_count,
      coalesce(sum(i.total_minor) filter (where i.status = 'open'),0)::bigint as open_total,
      coalesce(sum(i.total_minor) filter (where i.status = 'open' and i.due_date < ${today}),0)::bigint as past_due_total
    from invoices i where i.org_id = ${orgId}`);
  const col = await tx.execute(sql`
    select
      coalesce(sum(amount_minor) filter (where status='settled' and verification='provider_verified'),0)::bigint as settled_verified,
      coalesce(sum(amount_minor) filter (where status='settled' and verification='staff_attested'),0)::bigint as settled_attested,
      coalesce(sum(amount_minor) filter (where status='pending'),0)::bigint as pending
    from transactions where org_id = ${orgId} and kind in ('charge','manual_payment') and occurred_at > now() - interval '30 days'`);
  const ms = await tx.execute(sql`select status, billing_provider, count(*)::int as n from memberships where org_id = ${orgId} group by 1,2`);
  const i = inv.rows[0] as Record<string, unknown>;
  const c = col.rows[0] as Record<string, unknown>;
  // Open balance excludes amounts already settled on partially-paid invoices.
  const partial = await tx.execute(sql`
    select coalesce(sum(t.amount_minor),0)::bigint as s from transactions t join invoices i on i.id = t.invoice_id
    where i.org_id = ${orgId} and i.status = 'open' and t.status = 'settled' and t.kind in ('charge','manual_payment')`);
  return {
    openCount: Number(i.open_count),
    pastDueCount: Number(i.past_due_count),
    openBalance: int(i.open_total) - int((partial.rows[0] as Record<string, unknown>).s),
    pastDueTotal: int(i.past_due_total),
    settledVerified30: int(c.settled_verified),
    settledAttested30: int(c.settled_attested),
    pending30: int(c.pending),
    memberships: ms.rows as { status: string; billing_provider: string; n: number }[],
  };
}

/** One athlete and the account that pays for them, for a picker that already has a choice. null when they are not linked. */
export async function billablePair(tx: Tx, orgId: string, athleteId: string, payerAccountId: string) {
  if (![athleteId, payerAccountId].every((x) => /^[0-9a-f-]{36}$/i.test(x))) return null;
  const [r] = await tx
    .select({ first: people.firstName, last: people.lastName, payer: payerAccounts.name })
    .from(payerBeneficiaries)
    .innerJoin(payerAccounts, eq(payerAccounts.id, payerBeneficiaries.payerAccountId))
    .innerJoin(athletes, eq(athletes.id, payerBeneficiaries.athleteId))
    .innerJoin(people, eq(people.id, athletes.personId))
    .where(and(eq(payerAccounts.orgId, orgId), eq(athletes.id, athleteId), eq(payerAccounts.id, payerAccountId)));
  return r ? { id: `${athleteId}:${payerAccountId}`, label: `${r.first} ${r.last}, paid by ${r.payer}` } : null;
}

export async function membershipPlanOptions(tx: Tx, orgId: string, today: string) {
  return tx
    .select({ versionId: productVersions.id, name: products.name, version: productVersions.version, priceMinor: productVersions.priceMinor, currency: productVersions.currency, interval: productVersions.interval, sibling: productVersions.familyDiscount, effectiveFrom: productVersions.effectiveFrom, effectiveTo: productVersions.effectiveTo })
    .from(productVersions)
    .innerJoin(products, eq(products.id, productVersions.productId))
    .where(
      and(
        eq(products.orgId, orgId),
        eq(products.kind, "recurring_membership"),
        eq(products.active, true),
        sql`(${productVersions.effectiveTo} is null or ${productVersions.effectiveTo} >= ${today})`,
      ),
    )
    .orderBy(asc(products.name), asc(productVersions.version));
}

// ---------------------------------------------------------------------------
// Family "My Profile" read models (Bills, Payment History, Payment Methods). Read-only; every
// function scopes to the payer accounts the viewer is authorised to see.
// ---------------------------------------------------------------------------

/** For bills the viewer already listed: a one-line description and whether the latest online attempt failed. */
export async function billExtras(tx: Tx, v: Viewer, invoiceIds: string[]) {
  const out: Record<string, { description: string; lastAttemptFailed: boolean; pendingBank: boolean; bankReturned: boolean }> = {};
  if (!invoiceIds.length) return out;
  const lines = await tx
    .select({ invoiceId: invoiceLines.invoiceId, description: invoiceLines.description })
    .from(invoiceLines)
    .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
    .where(and(eq(invoices.orgId, v.orgId), inArray(invoiceLines.invoiceId, invoiceIds)))
    .orderBy(asc(invoiceLines.id));
  const attempts = await tx
    .select({ invoiceId: paymentAttempts.invoiceId, status: paymentAttempts.status, methodType: paymentAttempts.methodType })
    .from(paymentAttempts)
    .where(inArray(paymentAttempts.invoiceId, invoiceIds))
    .orderBy(desc(paymentAttempts.createdAt));
  const returned = await tx
    .select({ invoiceId: transactions.invoiceId })
    .from(transactions)
    .where(and(inArray(transactions.invoiceId, invoiceIds), eq(transactions.kind, "dispute"), eq(transactions.methodType, "us_bank_account")));
  for (const id of invoiceIds) {
    const mine = lines.filter((l) => l.invoiceId === id);
    const latest = attempts.find((a) => a.invoiceId === id);
    out[id] = {
      description: mine.length === 0 ? "" : mine.length === 1 ? mine[0].description : `${mine[0].description} + ${mine.length - 1} more`,
      lastAttemptFailed: latest?.status === "failed",
      // A bank debit in flight: shown as "Pending bank payment", never as paid.
      pendingBank: (latest?.status === "processing" || latest?.status === "pending") && latest.methodType === "us_bank_account",
      bankReturned: returned.some((r) => r.invoiceId === id),
    };
  }
  return out;
}

/** Payments and refunds on the viewer's payer accounts, newest first (no staff notes or recorders). */
export async function listPayments(tx: Tx, v: Viewer, limit = 200) {
  const scope = await viewablePayerIds(tx, v);
  return tx
    .select({
      id: transactions.id,
      occurredAt: transactions.occurredAt,
      kind: transactions.kind,
      status: transactions.status,
      amountMinor: transactions.amountMinor,
      currency: transactions.currency,
      provider: transactions.provider,
      methodType: transactions.methodType,
      verification: transactions.verification,
      invoiceId: transactions.invoiceId,
      invoiceNumber: invoices.number,
      payerName: payerAccounts.name,
    })
    .from(transactions)
    .innerJoin(payerAccounts, eq(payerAccounts.id, transactions.payerAccountId))
    .leftJoin(invoices, eq(invoices.id, transactions.invoiceId))
    .where(and(eq(transactions.orgId, v.orgId), payerFilter(scope, transactions.payerAccountId)))
    .orderBy(desc(transactions.occurredAt))
    .limit(limit);
}

/** Tokenised cards / bank accounts on file for the viewer's payer accounts (brand, last four, expiry only). */
export async function listPaymentMethods(tx: Tx, v: Viewer) {
  const scope = await viewablePayerIds(tx, v);
  return tx
    .select({
      id: paymentMethods.id,
      payerAccountId: paymentMethods.payerAccountId,
      provider: paymentMethods.provider,
      type: paymentMethods.type,
      brand: paymentMethods.brand,
      last4: paymentMethods.last4,
      expMonth: paymentMethods.expMonth,
      expYear: paymentMethods.expYear,
      isDefault: paymentMethods.isDefault,
    })
    .from(paymentMethods)
    .innerJoin(payerAccounts, eq(payerAccounts.id, paymentMethods.payerAccountId))
    .where(and(eq(payerAccounts.orgId, v.orgId), payerFilter(scope, paymentMethods.payerAccountId)))
    .orderBy(desc(paymentMethods.isDefault), desc(paymentMethods.createdAt));
}

/**
 * The next bill of each membership billed through Teamwork Hub or a connected provider: the date it is
 * scheduled for and the regular period price after any discount. Memberships billed elsewhere, ending
 * before the date, or on hold over it are left out. Nothing is created; this is a preview.
 */
export async function scheduledBills(tx: Tx, v: Viewer) {
  const rows = await listMemberships(tx, v);
  const out = [];
  for (const r of rows) {
    const m = r.m;
    const due = m.nextBillDate;
    if (!due || !["active", "trialing"].includes(m.status)) continue;
    if (!["manual", "stripe", "paypal"].includes(m.billingProvider)) continue;
    if (m.cancelAt && m.cancelAt <= due) continue;
    if (m.endDate && m.endDate <= due) continue;
    if ((await holdsFor(tx, m.id)).some((h) => h.startDate <= due && h.endDate >= due)) continue;
    const [version] = await tx.select().from(productVersions).where(eq(productVersions.id, m.productVersionId));
    if (!version) continue;
    const price = await periodPrice(tx, m, version);
    out.push({ membershipId: m.id, payerAccountId: m.payerAccountId, dueDate: due, description: `${r.productName}, ${r.first} ${r.last}`, amountMinor: price.net, currency: version.currency });
  }
  return out.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}
