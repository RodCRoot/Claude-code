/**
 * What the front desk should know about an athlete at the moment they walk in: a bill that is overdue,
 * a form nobody signed, a membership on hold, a first visit, a milestone, a birthday. Nothing here
 * stops a check-in. Money is shown only to people who may see billing; coaches get the rest.
 */
import { sql } from "drizzle-orm";
import type { Tx } from "@/db";
import { AuthzError, can, isStaff, type Viewer } from "@/lib/authz/policy";
import { missingForms } from "@/lib/forms/status";
import { VISIT_MILESTONES } from "@/lib/journey/templates";
import { formatMoney } from "@/lib/money";

export type RosterAlert = { key: "past_due" | "forms" | "hold" | "first_visit" | "milestone" | "birthday"; label: string; tone: "red" | "yellow" | "blue" | "green"; href: string | null };

/** `on` is the session's local date: holds and birthdays are judged on the day of the class. */
export async function rosterAlerts(tx: Tx, v: Viewer, athleteIds: string[], on: string): Promise<Map<string, RosterAlert[]>> {
  if (!isStaff(v)) throw new AuthzError();
  const out = new Map<string, RosterAlert[]>(athleteIds.map((id) => [id, []]));
  if (!athleteIds.length) return out;
  const ids = sql.join(athleteIds.map((id) => sql`${id}::uuid`), sql`, `);
  const add = (id: string, a: RosterAlert) => out.get(id)?.push(a);

  if (can(v, "billing.view_all")) {
    // Everything overdue on an account that pays for this athlete, so one stop at the desk settles the family.
    const owed = await tx.execute(sql`
      select pb.athlete_id, i.currency, count(*)::int as n, min(i.id::text) as invoice_id,
        sum(i.total_minor - coalesce((select sum(t.amount_minor) from transactions t where t.invoice_id = i.id and t.status = 'settled' and t.kind in ('charge','manual_payment')), 0))::bigint as owed
      from payer_beneficiaries pb join invoices i on i.payer_account_id = pb.payer_account_id
      where i.org_id = ${v.orgId} and pb.athlete_id in (${ids}) and i.status = 'open' and i.due_date < ${on}::date
      group by pb.athlete_id, i.currency`);
    for (const r of owed.rows as { athlete_id: string; currency: string; n: number; invoice_id: string; owed: string }[]) {
      const minor = Number(r.owed);
      if (minor <= 0) continue;
      add(r.athlete_id, { key: "past_due", label: `Past due ${formatMoney(minor, r.currency)}${r.n > 1 ? ` (${r.n} bills)` : ""}`, tone: "red", href: r.n === 1 ? `/billing/invoices/${r.invoice_id}` : `/billing/invoices?status=past_due&athlete=${r.athlete_id}` });
    }
  }

  for (const f of await missingForms(tx, v.orgId, { athleteIds }))
    add(f.athleteId, { key: "forms", label: f.items.length === 1 ? `Needs ${f.items[0].templateName}` : `Needs ${f.items.length} forms`, tone: "yellow", href: can(v, "schedule.manage") ? `/people/${f.personId}` : null });

  const facts = await tx.execute(sql`
    select a.id, to_char(p.date_of_birth, 'MM-DD') as born,
      (select count(*)::int from bookings b join schedule_sessions s on s.id = b.session_id where b.athlete_id = a.id and b.status = 'attended' and (s.starts_at at time zone s.timezone)::date < ${on}::date) as before,
      (select max(h.end_date)::text from membership_holds h join memberships m on m.id = h.membership_id
        where m.athlete_id = a.id and h.kind = 'hold' and h.start_date <= ${on}::date and h.end_date >= ${on}::date) as hold_until
    from athletes a join people p on p.id = a.person_id where a.org_id = ${v.orgId} and a.id in (${ids})`);
  for (const r of facts.rows as { id: string; born: string | null; before: number; hold_until: string | null }[]) {
    if (r.hold_until) add(r.id, { key: "hold", label: `On hold until ${Number(r.hold_until.slice(5, 7))}/${Number(r.hold_until.slice(8))}`, tone: "yellow", href: null });
    if (r.before === 0) add(r.id, { key: "first_visit", label: "First visit", tone: "blue", href: null });
    else if ((VISIT_MILESTONES as readonly number[]).includes(r.before + 1)) add(r.id, { key: "milestone", label: `Visit ${r.before + 1}`, tone: "green", href: null });
    if (r.born === on.slice(5)) add(r.id, { key: "birthday", label: "Birthday", tone: "green", href: null });
  }
  return out;
}
