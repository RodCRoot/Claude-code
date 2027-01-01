import { and, asc, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";
import type { Tx } from "@/db";
import { classSeries, facilityClosures, locations, scheduleSessions } from "@/db/schema";
import { UserError } from "@/lib/actions";
import { audit } from "@/lib/audit";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { queueCalendarSync } from "@/lib/calendar/sync";
import { getLocation } from "@/lib/locations";
import { addDaysYmd, fmt, localToUtc, localYmd } from "@/lib/time";
import { actorOf, orgTimezone, pgCode } from "./common";
import { cancelSession } from "./sessions";

/**
 * Closing the gym: a snow day, a holiday, or closing early. One closure cancels every class in its time
 * span (credits go back, families are told the way any cancellation tells them) and keeps the schedule
 * generator and the private-session finder out of it. Reopening puts the classes back, without the people:
 * they were told it was off, so they choose again. Staff can still add a one-off class inside a closure,
 * for a holiday special.
 */
export type ClosureInput = { from: string; to?: string | null; /** Close early on the first day, "15:00". */ fromTime?: string | null; locationId?: string | null; reason: string };
export type Closure = typeof facilityClosures.$inferSelect;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (s: string) => YMD.test(s) && !Number.isNaN(Date.parse(s)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const MAX_DAYS = 31;

async function readSpan(tx: Tx, v: Viewer, input: Omit<ClosureInput, "reason">, now: Date) {
  const tz = await orgTimezone(tx, v.orgId);
  const to = input.to || input.from;
  if (!realDate(input.from)) throw new UserError("Choose the day you are closed.", { from: "Choose a date" });
  if (!realDate(to) || to < input.from) throw new UserError("The last day has to be the first day or later.", { to: "Check this date" });
  if (to > addDaysYmd(input.from, MAX_DAYS - 1)) throw new UserError(`A closure can be up to ${MAX_DAYS} days.`, { to: "Too long" });
  if (input.fromTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.fromTime)) throw new UserError("Check the closing time.", { fromTime: "Like 15:00" });
  const startsAt = localToUtc(input.from, input.fromTime || "00:00", tz);
  const endsAt = localToUtc(addDaysYmd(to, 1), "00:00", tz);
  if (endsAt <= now) throw new UserError("That day is over.", { from: "Choose today or later" });
  const locationId = input.locationId ? (await getLocation(tx, v.orgId, input.locationId)).id : null;
  return { tz, startsAt, endsAt, locationId };
}

/** Classes not started yet that overlap the span. A location closure leaves classes without a location alone. */
async function affected(tx: Tx, orgId: string, span: { startsAt: Date; endsAt: Date; locationId: string | null }, now: Date) {
  return tx
    .select({
      id: scheduleSessions.id,
      title: scheduleSessions.title,
      startsAt: scheduleSessions.startsAt,
      // Written out in full: in a one-table select the builder drops table names, and "id" would mean the booking's.
      booked: sql<number>`(select count(*)::int from bookings b where b.session_id = "schedule_sessions"."id" and b.status in ('booked','waitlisted'))`,
    })
    .from(scheduleSessions)
    .where(
      and(
        eq(scheduleSessions.orgId, orgId),
        eq(scheduleSessions.status, "scheduled"),
        gt(scheduleSessions.startsAt, now),
        lt(scheduleSessions.startsAt, span.endsAt),
        gt(scheduleSessions.endsAt, span.startsAt),
        span.locationId ? eq(scheduleSessions.locationId, span.locationId) : undefined,
      ),
    )
    .orderBy(asc(scheduleSessions.startsAt), asc(scheduleSessions.id));
}

/** What closing would cancel. Changes nothing. */
export async function previewClosure(tx: Tx, v: Viewer, input: Omit<ClosureInput, "reason">, now = new Date()) {
  assertCan(v, "schedule.manage");
  const span = await readSpan(tx, v, input, now);
  const sessions = await affected(tx, v.orgId, span, now);
  return { ...span, sessions, bookings: sessions.reduce((n, s) => n + s.booked, 0) };
}

export async function closeGym(tx: Tx, v: Viewer, input: ClosureInput, now = new Date()) {
  assertCan(v, "schedule.manage");
  const reason = input.reason.trim();
  if (!reason) throw new UserError("Say why, families see it.", { reason: "Required" });
  if (reason.length > 120) throw new UserError("Keep the reason under 120 characters.", { reason: "Too long" });
  const span = await readSpan(tx, v, input, now);
  const [same] = await tx
    .select({ id: facilityClosures.id })
    .from(facilityClosures)
    .where(and(eq(facilityClosures.orgId, v.orgId), isNull(facilityClosures.reopenedAt), eq(facilityClosures.startsAt, span.startsAt), eq(facilityClosures.endsAt, span.endsAt), span.locationId ? eq(facilityClosures.locationId, span.locationId) : isNull(facilityClosures.locationId)));
  if (same) throw new UserError("The gym is already closed then.");
  const [closure] = await tx.insert(facilityClosures).values({ orgId: v.orgId, startsAt: span.startsAt, endsAt: span.endsAt, locationId: span.locationId, reason, createdBy: v.userId }).returning();
  const list = await affected(tx, v.orgId, span, now);
  let released = 0;
  // Same lock order as every other multi-session change, so two of them cannot deadlock.
  for (const s of [...list].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    released += (await cancelSession(tx, v, { sessionId: s.id, reason: `Closed: ${reason}`, now })).released;
    await tx.update(scheduleSessions).set({ closureId: closure.id }).where(eq(scheduleSessions.id, s.id));
  }
  await audit(tx, actorOf(v), "schedule.close", "facility_closure", closure.id, { summary: `Closed ${closureLabel(closure, span.tz)}: ${reason} (${list.length} class(es), ${released} booking(s))` });
  return { closure, cancelled: list.length, released };
}

/** Undo a closure from now on: its future classes come back, empty. Private sessions do not; nobody is in them. */
export async function reopenGym(tx: Tx, v: Viewer, id: string, now = new Date()) {
  assertCan(v, "schedule.manage");
  const [c] = await tx.select().from(facilityClosures).where(and(eq(facilityClosures.id, id), eq(facilityClosures.orgId, v.orgId))).for("update");
  if (!c) throw new UserError("Closure not found.");
  if (c.reopenedAt) throw new UserError("This was already reopened.");
  if (c.endsAt <= now) throw new UserError("This closure is over.");
  await tx.update(facilityClosures).set({ reopenedAt: now, reopenedBy: v.userId }).where(eq(facilityClosures.id, c.id));
  const tz = await orgTimezone(tx, v.orgId);
  const others = await closuresBetween(tx, v.orgId, c.startsAt, c.endsAt);
  const rows = await tx
    .select({ s: scheduleSessions, seriesActive: classSeries.active, seriesEnds: classSeries.endsOn })
    .from(scheduleSessions)
    .leftJoin(classSeries, eq(classSeries.id, scheduleSessions.seriesId))
    .where(and(eq(scheduleSessions.closureId, c.id), eq(scheduleSessions.status, "cancelled"), ne(scheduleSessions.visibility, "private"), gt(scheduleSessions.startsAt, now)))
    .orderBy(asc(scheduleSessions.id));
  let restored = 0;
  let conflicts = 0;
  for (const { s, seriesActive, seriesEnds } of rows) {
    if (s.seriesId && (!seriesActive || (seriesEnds && localYmd(s.startsAt, s.timezone) > seriesEnds))) continue; // the class itself was ended
    const still = closedBy(others, s);
    if (still) {
      // Another closure covers it: that one brings it back.
      await tx.update(scheduleSessions).set({ closureId: still.id, cancelReason: `Closed: ${still.reason}` }).where(eq(scheduleSessions.id, s.id));
      continue;
    }
    try {
      await tx.transaction((sp) => sp.update(scheduleSessions).set({ status: "scheduled", cancelReason: null, reopenedAt: now, version: s.version + 1, updatedAt: now }).where(eq(scheduleSessions.id, s.id)));
    } catch (e) {
      if (pgCode(e) !== "23P01") throw e; // the coach or room was booked for something else meanwhile
      conflicts++;
      continue;
    }
    await queueCalendarSync(tx, s.id);
    restored++;
  }
  await audit(tx, actorOf(v), "schedule.reopen", "facility_closure", c.id, { summary: `Reopened ${closureLabel(c, tz)}: ${restored} class(es) back on the schedule` });
  return { restored, conflicts };
}

/** Closures in force that touch a span. No permission check: when the gym is closed is not a secret. */
export async function closuresBetween(tx: Tx, orgId: string, from: Date, to: Date) {
  return tx
    .select({ id: facilityClosures.id, startsAt: facilityClosures.startsAt, endsAt: facilityClosures.endsAt, reason: facilityClosures.reason, locationId: facilityClosures.locationId, location: locations.name })
    .from(facilityClosures)
    .leftJoin(locations, eq(locations.id, facilityClosures.locationId))
    .where(and(eq(facilityClosures.orgId, orgId), isNull(facilityClosures.reopenedAt), lt(facilityClosures.startsAt, to), gt(facilityClosures.endsAt, from)))
    .orderBy(asc(facilityClosures.startsAt));
}

type Span = { id: string; startsAt: Date; endsAt: Date; locationId: string | null; reason: string };
export function closedBy(closures: Span[], s: { startsAt: Date; endsAt: Date; locationId: string | null }) {
  return closures.find((c) => c.startsAt < s.endsAt && c.endsAt > s.startsAt && (!c.locationId || c.locationId === s.locationId)) ?? null;
}

/** "Thu Jan 1", "Thu Jan 1 to Fri Jan 2", "Thu Jan 1 from 3:00 PM". */
export function closureLabel(c: { startsAt: Date; endsAt: Date }, tz: string) {
  const first = localYmd(c.startsAt, tz);
  const last = addDaysYmd(localYmd(c.endsAt, tz), -1);
  const time = fmt(c.startsAt, "HH:mm", tz) === "00:00" ? "" : ` from ${fmt(c.startsAt, "h:mm a", tz)}`;
  return `${fmt(c.startsAt, "EEE MMM d", tz)}${time}${last > first ? ` to ${fmt(new Date(c.endsAt.getTime() - 1), "EEE MMM d", tz)}` : ""}`;
}
