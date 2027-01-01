import { and, asc, eq, gt, inArray, notExists, sql } from "drizzle-orm";
import type { Tx } from "@/db";
import { athletes, bookings, eventRegistrations, events, eventWaitlistEntries, guardianships, invoices, leads, payerAuthorizations, paymentAttempts, people, scheduleSessions, serviceTypes } from "@/db/schema";
import { leadSport } from "@/lib/crm/lead-vocab";
import { leadNotLost } from "@/lib/crm/stages";
import { eventSessionRows } from "@/lib/events/confirm";
import { familyName } from "@/lib/growth/shop";
import { formatMoney } from "@/lib/money";
import { recipientForPerson, routeForAthlete, type MessagingSettings, type Recipient } from "@/lib/messaging/routing";
import { fmt } from "@/lib/time";
import { leadCandidate, type Candidate, type Scope } from "./engine";
import type { RuleConditions } from "./rules";

/** Triggers about something still ahead: a booked class, a camp sign-up, a spot offered from a waitlist. */
type Ctx = { tx: Tx; orgId: string; cond: RuleConditions; scope: Scope; days: number; now: Date; s: MessagingSettings; limit: number };

const WHEN = "EEE MMM d, h:mm a";
const link = (path: string) => `${(process.env.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "")}${path}`;
const sportSql = (sport?: string) => (sport ? sql`lower(${athletes.sport}) = ${sport.toLowerCase()}` : undefined);

/** People allowed to pay on a billing account, or only to see its bills. */
async function payers(tx: Tx, orgId: string, payerAccountId: string, right: "canPay" | "canViewInvoices") {
  const rows = await tx.select({ personId: payerAuthorizations.personId }).from(payerAuthorizations).where(and(eq(payerAuthorizations.payerAccountId, payerAccountId), eq(payerAuthorizations[right], true)));
  return (await Promise.all(rows.map((r) => recipientForPerson(tx, orgId, r.personId, "guardian")))).filter((r): r is Recipient => !!r);
}

/** A booked session starts within the window. Bookings made inside the window need no reminder. */
export async function sessionReminders(x: Ctx): Promise<Candidate[]> {
  // A queued message is re-checked with one id, so only that kind is looked up.
  return [...(x.scope.leadId ? [] : await bookingReminders(x)), ...(x.scope.bookingId ? [] : await leadReminders(x))];
}

/** New families given a time, who have no booking yet. */
async function leadReminders({ tx, orgId, cond, scope, days, now, s, limit }: Ctx): Promise<Candidate[]> {
  const rows = await tx
    .select({ l: leads, sess: scheduleSessions })
    .from(leads)
    .innerJoin(scheduleSessions, eq(scheduleSessions.id, leads.assessmentSessionId))
    .innerJoin(serviceTypes, eq(serviceTypes.id, scheduleSessions.serviceTypeId))
    .where(
      and(
        eq(leads.orgId, orgId),
        sql`${leads.convertedAt} is null`,
        leadNotLost,
        eq(scheduleSessions.status, "scheduled"),
        gt(scheduleSessions.startsAt, now),
        sql`${scheduleSessions.startsAt} <= ${new Date(now.getTime() + days * 86_400_000)}`,
        scope.leadId ? eq(leads.id, scope.leadId) : undefined,
        cond.serviceKind ? sql`${serviceTypes.kind} = ${cond.serviceKind}` : undefined,
      ),
    )
    .orderBy(asc(scheduleSessions.startsAt))
    .limit(limit);
  const out: Candidate[] = [];
  for (const { l, sess } of rows) {
    if (cond.sport && (leadSport(l) ?? "").toLowerCase() !== cond.sport.toLowerCase()) continue;
    const c = await leadCandidate(tx, orgId, l, `start:${sess.id}:${sess.startsAt.toISOString()}`, { session_title: sess.title, session_time: fmt(sess.startsAt, WHEN, s.timezone) });
    if (c) out.push(c);
  }
  return out;
}

async function bookingReminders({ tx, orgId, cond, scope, days, now, s, limit }: Ctx): Promise<Candidate[]> {
  const rows = await tx
    .select({ b: bookings, sess: scheduleSessions })
    .from(bookings)
    .innerJoin(scheduleSessions, eq(scheduleSessions.id, bookings.sessionId))
    .innerJoin(serviceTypes, eq(serviceTypes.id, scheduleSessions.serviceTypeId))
    .innerJoin(athletes, eq(athletes.id, bookings.athleteId))
    .where(
      and(
        eq(bookings.orgId, orgId),
        eq(bookings.status, "booked"),
        eq(scheduleSessions.status, "scheduled"),
        gt(scheduleSessions.startsAt, now),
        sql`${scheduleSessions.startsAt} <= ${new Date(now.getTime() + days * 86_400_000)}`,
        sql`${bookings.createdAt} <= ${scheduleSessions.startsAt} - make_interval(days => ${days})`,
        scope.bookingId ? eq(bookings.id, scope.bookingId) : undefined,
        cond.serviceKind ? sql`${serviceTypes.kind} = ${cond.serviceKind}` : undefined,
        sportSql(cond.sport),
      ),
    )
    .orderBy(asc(scheduleSessions.startsAt))
    .limit(limit);
  const out: Candidate[] = [];
  for (const { b, sess } of rows) {
    const a = await routeForAthlete(tx, orgId, b.athleteId, s);
    if (!a) continue;
    const name = `${a.athleteFirstName} ${a.athleteLastName}`;
    out.push({
      entityType: "booking",
      entityId: b.id,
      // A class moved to a new time is worth a new reminder.
      period: `start:${sess.startsAt.toISOString()}`,
      label: `${sess.title} for ${name}`,
      athleteId: b.athleteId,
      leadId: null,
      recipients: a.recipients,
      vars: { athlete_first_name: a.athleteFirstName, athlete_name: name, session_title: sess.title, session_time: fmt(sess.startsAt, WHEN, s.timezone) },
      taskAssigneeUserId: sess.coachUserId,
      relatedPersonId: a.athletePersonId,
    });
  }
  return out;
}

/** Camp and clinic sign-ups, one per bill so siblings signed up together make one message. */
export async function eventBills({ tx, orgId, cond, scope, days, now, s, limit }: Ctx, kind: "registered" | "payment_due"): Promise<Candidate[]> {
  const rows = await tx
    .select({ reg: eventRegistrations, event: events, inv: invoices, first: people.firstName, last: people.lastName, personId: people.id })
    .from(eventRegistrations)
    .innerJoin(events, eq(events.id, eventRegistrations.eventId))
    .innerJoin(invoices, eq(invoices.id, eventRegistrations.invoiceId))
    .innerJoin(athletes, eq(athletes.id, eventRegistrations.athleteId))
    .innerJoin(people, eq(people.id, athletes.personId))
    .where(
      and(
        eq(eventRegistrations.orgId, orgId),
        scope.invoiceId ? eq(invoices.id, scope.invoiceId) : undefined,
        sportSql(cond.sport),
        kind === "registered"
          ? and(inArray(eventRegistrations.status, ["held", "confirmed"]), sql`${eventRegistrations.createdAt} >= ${new Date(now.getTime() - 2 * 86_400_000)}`)
          : and(
              eq(eventRegistrations.status, "held"),
              gt(eventRegistrations.holdExpiresAt, now),
              sql`${eventRegistrations.holdExpiresAt} <= ${new Date(now.getTime() + days * 86_400_000)}`,
              eq(invoices.status, "open"),
              // Someone is paying right now, or the bank has not answered yet.
              notExists(tx.select({ x: sql`1` }).from(paymentAttempts).where(and(eq(paymentAttempts.invoiceId, invoices.id), inArray(paymentAttempts.status, ["processing", "pending"])))),
            ),
      ),
    )
    .orderBy(asc(eventRegistrations.createdAt), asc(people.firstName))
    .limit(limit);
  const out: Candidate[] = [];
  for (const id of new Set(rows.map((r) => r.inv.id))) {
    const group = rows.filter((r) => r.inv.id === id);
    const { event, inv, reg } = group[0];
    const names = group.map((g) => g.first).join(" and ");
    const start = (await eventSessionRows(tx, event.id)).find((x) => x.status === "scheduled")?.startsAt;
    out.push({
      entityType: "invoice",
      entityId: id,
      period: kind === "registered" ? "registered" : `hold:${reg.holdExpiresAt!.toISOString()}`,
      label: `${event.name} for ${names}`,
      athleteId: group.length === 1 ? reg.athleteId : null,
      leadId: null,
      recipients: await payers(tx, orgId, reg.payerAccountId, kind === "registered" ? "canViewInvoices" : "canPay"),
      vars: {
        athlete_first_name: names,
        athlete_name: group.map((g) => `${g.first} ${g.last}`).join(" and "),
        event_name: familyName(event.name),
        event_start: start ? fmt(start, WHEN, s.timezone) : null,
        event_link: link(`/shop/camps/${event.id}`),
        payment_status: reg.status === "confirmed" ? "The spot is confirmed." : `The spot is held until ${fmt(reg.holdExpiresAt!, WHEN, s.timezone)}. Pay ${formatMoney(inv.totalMinor, inv.currency)} by then to keep it.`,
        pay_by: reg.holdExpiresAt ? fmt(reg.holdExpiresAt, WHEN, s.timezone) : null,
        invoice_number: inv.number,
        invoice_amount: formatMoney(inv.totalMinor, inv.currency),
      },
      taskAssigneeUserId: null,
      relatedPersonId: group[0].personId,
    });
  }
  return out;
}

/** A waitlisted athlete has a spot waiting. Only people who can take it: they pay on the account and book for the athlete. */
export async function spotOffers({ tx, orgId, cond, scope, now, s, limit }: Ctx): Promise<Candidate[]> {
  const rows = await tx
    .select({ e: eventWaitlistEntries, event: events, first: people.firstName, last: people.lastName, personId: people.id })
    .from(eventWaitlistEntries)
    .innerJoin(events, eq(events.id, eventWaitlistEntries.eventId))
    .innerJoin(athletes, eq(athletes.id, eventWaitlistEntries.athleteId))
    .innerJoin(people, eq(people.id, athletes.personId))
    .where(
      and(
        eq(eventWaitlistEntries.orgId, orgId),
        eq(events.status, "published"),
        eq(eventWaitlistEntries.status, "offered"),
        gt(eventWaitlistEntries.offerExpiresAt, now),
        scope.waitlistEntryId ? eq(eventWaitlistEntries.id, scope.waitlistEntryId) : undefined,
        sportSql(cond.sport),
      ),
    )
    .orderBy(asc(eventWaitlistEntries.offerExpiresAt))
    .limit(limit);
  const out: Candidate[] = [];
  for (const r of rows) {
    const bookers = await tx.select({ id: guardianships.guardianPersonId }).from(guardianships).where(and(eq(guardianships.athleteId, r.e.athleteId), eq(guardianships.status, "active"), eq(guardianships.canBook, true)));
    const may = new Set([r.personId, ...bookers.map((b) => b.id)]);
    out.push({
      entityType: "waitlist_entry",
      entityId: r.e.id,
      period: `offer:${r.e.offeredAt?.toISOString() ?? ""}`,
      label: `${r.event.name} spot for ${r.first} ${r.last}`,
      athleteId: r.e.athleteId,
      leadId: null,
      recipients: (await payers(tx, orgId, r.e.payerAccountId, "canPay")).filter((p) => may.has(p.personId)),
      vars: { athlete_first_name: r.first, athlete_name: `${r.first} ${r.last}`, event_name: familyName(r.event.name), event_link: link(`/shop/camps/${r.event.id}`), offer_expires: fmt(r.e.offerExpiresAt!, WHEN, s.timezone) },
      taskAssigneeUserId: null,
      relatedPersonId: r.personId,
    });
  }
  return out;
}
