/**
 * One calendar for an athlete: outside events (practice, games, tournaments, private training,
 * school workouts, travel, rest), the athlete's Teamwork bookings, recommended training
 * times, and the days off at the athlete's school(s), together by day.
 *
 * Access: who may see the season calendar today (profile.read on the athlete) may see this,
 * bookings included, as on the family schedule. Log and check status only appears with
 * training.read. Answers never appear here; they stay on the check pages behind their own
 * capabilities (src/lib/anywhere/after-check.ts).
 *
 * Time zone: every date is a facility-local date and every time is rendered in the facility time
 * zone, the same way My Season does it, so a daylight saving change moves nothing.
 */
import { and, eq, gte, inArray, lte, ne } from "drizzle-orm";
import type { Tx } from "@/db";
import { bookings, scheduleSessions } from "@/db/schema";
import { AuthzError, isStaff, type Viewer } from "@/lib/authz/policy";
import { addDaysYmd, isoWeekday, localDayBounds, localYmd, startOfWeekYmd } from "@/lib/time";
import { AFTER_CHECK_MAX_DAYS_BACK, afterCheckSections, answerableFrom } from "./after-check";
import { orgCalendarSettings } from "./calendar-settings";
import { anywhereAccess, type AnywhereAccess } from "./common";
import { isPrimerDay, trainingRecommendations, type Recommendation, type TrainingRecommendations } from "./recommend";
import { schoolDaysFor, schoolNotesOn, type SchoolDayNote } from "./school-calendars";
import { calendarForAthlete, type CalendarItem } from "./season";

/** What the calendar says about an outside event's after-activity check. Null = nothing to show. */
export type CheckState = "open" | "answered" | "cancelled" | "did_not_go" | null;

export type CalendarEntry =
  | { type: "event"; key: string; sort: number; item: CalendarItem; check: CheckState; checkHref: string | null }
  | { type: "booking"; key: string; sort: number; sessionId: string; title: string; startsAt: Date; endsAt: Date; status: "booked" | "attended" | "waitlisted"; href: string; /** Booked or attended the day before a game, with the owner's primer switch on. Shown as "Primer lift". */ primer: boolean }
  | { type: "recommendation"; key: string; sort: number; rec: Recommendation };

export type CalendarDay = {
  date: string;
  isToday: boolean;
  isPast: boolean;
  entries: CalendarEntry[];
  /** School days off (and early releases) that cover this date, as all-day text. Never an activity, never a rest day. */
  school: SchoolDayNote[];
};

export type AthleteCalendar = {
  athleteId: string;
  firstName: string;
  tz: string;
  today: string;
  from: string;
  to: string;
  access: AnywhereAccess;
  /** May this viewer answer after-activity checks for this athlete (effort part)? */
  canAnswer: boolean;
  days: CalendarDay[];
  recommendations: TrainingRecommendations;
};

/** Pure: the Monday-to-Sunday weeks that cover a month ("2026-12"). */
export function monthGrid(month: string): { from: string; to: string; weeks: string[][] } {
  const first = `${month}-01`;
  const [y, m] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const last = `${month}-${String(lastDay).padStart(2, "0")}`;
  const from = startOfWeekYmd(first);
  const to = addDaysYmd(startOfWeekYmd(last), 6);
  const weeks: string[][] = [];
  for (let d = from; d <= to; d = addDaysYmd(d, 7)) weeks.push(Array.from({ length: 7 }, (_, i) => addDaysYmd(d, i)));
  return { from, to, weeks };
}

/** Pure: shift a "YYYY-MM" month. */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export const isMonth = (s: string | undefined | null): s is string => !!s && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
export const isYmd = (s: string | undefined | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

const sortKey = (startsAt: Date | null, dayStart: Date) => (startsAt ? startsAt.getTime() - dayStart.getTime() : -1);

/**
 * Everything on the athlete's calendar between two local dates (at most 62 days), with the
 * recommended training times of the next 14 days laid on the same days.
 */
export async function athleteCalendar(tx: Tx, v: Viewer, athleteId: string, range: { from: string; to: string }, now = new Date()): Promise<AthleteCalendar> {
  const { tz } = await orgCalendarSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const access = await anywhereAccess(tx, v, athleteId, today);
  if (!access?.canSeeSeason) throw new AuthzError();
  const from = range.from;
  const to = range.to < from ? from : range.to > addDaysYmd(from, 61) ? addDaysYmd(from, 61) : range.to;

  // One day past the end, so a booking on the last day knows whether a game follows it.
  const withNext = await calendarForAthlete(tx, v, athleteId, from, addDaysYmd(to, 1));
  const items = withNext.filter((i) => i.date <= to);
  const gameDays = new Set(withNext.filter((i) => i.kind === "game" || i.kind === "tournament").map((i) => i.date));
  const sections = access.canSeeTraining ? await afterCheckSections(tx, v, athleteId, today) : null;
  const recommendations = await trainingRecommendations(tx, v, athleteId, now);

  const start = localDayBounds(from, tz).start;
  const end = localDayBounds(to, tz).end;
  const booked = await tx
    .select({ id: bookings.id, sessionId: scheduleSessions.id, title: scheduleSessions.title, startsAt: scheduleSessions.startsAt, endsAt: scheduleSessions.endsAt, status: bookings.status })
    .from(bookings)
    .innerJoin(scheduleSessions, eq(scheduleSessions.id, bookings.sessionId))
    .where(
      and(
        eq(bookings.orgId, v.orgId),
        eq(scheduleSessions.orgId, v.orgId),
        eq(bookings.athleteId, athleteId),
        inArray(bookings.status, ["booked", "attended", "waitlisted"]),
        ne(scheduleSessions.status, "cancelled"),
        gte(scheduleSessions.startsAt, start),
        lte(scheduleSessions.startsAt, end),
      ),
    )
    .orderBy(scheduleSessions.startsAt, scheduleSessions.id);

  const staff = isStaff(v);
  const oldest = addDaysYmd(today, -AFTER_CHECK_MAX_DAYS_BACK);
  const byDay = new Map<string, CalendarEntry[]>();
  const push = (date: string, e: CalendarEntry) => byDay.set(date, [...(byDay.get(date) ?? []), e]);

  for (const item of items) {
    const dayStart = localDayBounds(item.date, tz).start;
    let check: CheckState = null;
    if (item.loggable && access.canSeeTraining) {
      if (item.checked === "cancelled" || item.checked === "did_not_go") check = item.checked;
      else if (item.checked === "yes" || item.log) check = "answered";
      else if (item.date >= oldest && answerableFrom(item, tz) <= now) check = "open";
    }
    push(item.date, {
      type: "event",
      key: `e:${item.eventId}:${item.date}`,
      sort: sortKey(item.startsAt, dayStart),
      item,
      check,
      checkHref: check ? `/anywhere/check/${item.eventId}/${item.date}` : null,
    });
  }
  for (const b of booked) {
    const date = localYmd(b.startsAt, tz);
    push(date, {
      type: "booking",
      key: `b:${b.id}`,
      sort: sortKey(b.startsAt, localDayBounds(date, tz).start),
      sessionId: b.sessionId,
      title: b.title,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      status: b.status as "booked" | "attended" | "waitlisted",
      // Read from the calendar each time, never stored: the booking is the day before a game.
      primer: recommendations.rules.primerLift && b.status !== "waitlisted" && isPrimerDay(gameDays, date),
      href: staff ? `/schedule/sessions/${b.sessionId}` : `/schedule/classes/${b.sessionId}`,
    });
  }
  for (const rec of recommendations.recommendations) {
    if (rec.date < from || rec.date > to) continue;
    const firstSession = rec.sessions[0];
    push(rec.date, { type: "recommendation", key: `r:${rec.date}`, sort: firstSession ? sortKey(firstSession.startsAt, localDayBounds(rec.date, tz).start) : 86_400_000, rec });
  }

  // The athlete's schools: confirmed periods of linked calendars, plus ranges typed for this athlete only.
  const spans = (await schoolDaysFor(tx, v.orgId, [athleteId], from, to)).get(athleteId)?.spans ?? [];
  const days: CalendarDay[] = [];
  for (let d = from; d <= to; d = addDaysYmd(d, 1)) {
    const entries = (byDay.get(d) ?? []).sort((a, b) => a.sort - b.sort || a.key.localeCompare(b.key));
    days.push({ date: d, isToday: d === today, isPast: d < today, entries, school: schoolNotesOn(spans, d) });
  }
  return { athleteId, firstName: access.firstName, tz, today, from, to, access, canAnswer: sections?.effort ?? false, days, recommendations };
}

export const WEEKDAY_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const weekdayName = (ymd: string) => WEEKDAY_LONG[isoWeekday(ymd) - 1];
