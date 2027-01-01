import { and, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";
import type { Tx } from "@/db";
import { anywhereSeasonEvents, bookings, scheduleSessions, serviceTypes, type SeasonEventKind } from "@/db/schema";
import { AuthzError, isStaff, type Viewer } from "@/lib/authz/policy";
import { bookingSettings } from "@/lib/scheduling/common";
import { checkEligibility } from "@/lib/scheduling/eligibility";
import { addDaysYmd, daysBetween, fmt, isoWeekday, localToUtc, localYmd, startOfWeekYmd } from "@/lib/time";
import { orgCalendarSettings, weeklyTargetFor, type RecommendationRules, type WeeklyTarget } from "./calendar-settings";
import { anywhereAccess, EVENT_KIND_LABEL, isLoggableKind } from "./common";
import { schoolDaysFor, schoolDaysOff } from "./school-calendars";
import { eventOccurrences } from "./season";

/**
 * training_slot_recommendation_v1: which bookable Teamwork sessions suit this athlete over the
 * next 14 days, ranked, each with one plain reason.
 *
 * SCHEDULE ONLY. The inputs are the athlete's outside events, their existing Teamwork bookings,
 * the sessions they could book that still have room, and a weekly target. Nothing in this file
 * reads wellness answers, soreness, pain or body-map reports, injury notes or load numbers, and
 * nothing here may start to: the app never diagnoses and never clears anyone to train. A coach or
 * a parent decides. A test adds a severe pain report and checks the output does not change.
 *
 * Nothing here books, charges, requests or messages. Each result links into the existing booking
 * flow, which keeps enforcing eligibility, credits, capacity and payment.
 *
 * Primer lift (owner decision 2026-12-14): training the day before a game is encouraged. With the
 * owner's switch on (the default), the calendar day before a game or the first day of a
 * tournament is ranked up and carries the label "Primer lift". The label comes from the calendar
 * alone. It names the slot; it does not say what the workout contains and it does not say the
 * athlete is ready or cleared. The hard rules still win: no primer on a game day, a rest day, a
 * travel day, a day already booked, or a day that would break the days-in-a-row limit.
 *
 * School days (owner request 2026-12-14): one optional rule, off until an owner types a time. "On
 * school days, do not recommend sessions that start before HH:MM." It applies only to an athlete
 * linked to a K to 12 school calendar, Monday to Friday. A confirmed break or no-school day lifts
 * it for that athlete, and the reason says so. A school day off is never a rest day and never
 * rules a day out or blocks a primer lift. This is still schedule data only.
 *
 * How a day is ranked inside its week, most important first:
 *   1. it has some time left to train: a day whose outside events leave none goes last
 *   2. it has a session the athlete can book that keeps the gap from outside events
 *   3. it is a primer day (switch on)
 *   4. nothing else is on that day (a primer day is not marked down for having a practice)
 *   5. it is furthest from the other gym days of the week
 *   6. it is the earlier date
 */
export const RECOMMENDATION_FORMULA = "training_slot_recommendation_v1" as const;
export const RECOMMENDATION_DAYS = 14;
/** An outside event with a start time but no end time is treated as lasting this long. */
export const ASSUMED_EVENT_MINUTES = 120;
const MAX_SESSIONS_PER_DAY = 3;
const MAX_ALTERNATIVES = 4;
/** The label for a gym session the day before a game. Fixed wording: owners switch it on or off, they do not rename it. */
export const PRIMER_LABEL = "Primer lift" as const;

/** Pure: is `date` the calendar day before a game or tournament day, and not a game day itself? */
export function isPrimerDay(gameDays: ReadonlySet<string>, date: string): boolean {
  return gameDays.has(addDaysYmd(date, 1)) && !gameDays.has(date);
}

export type RecEvent = { date: string; kind: SeasonEventKind; title: string; startsAt: Date | null; endsAt: Date | null };
export type RecBooking = { date: string };
export type RecSlot = { sessionId: string; title: string; date: string; startsAt: Date; endsAt: Date; openSpots: number };
export type RecInput = {
  /** Facility-local date. Day 1 of the 14. */
  today: string;
  now: Date;
  tz: string;
  rules: RecommendationRules;
  weeklyTarget: number;
  /** Outside events from `maxDaysInARow + 1` days before today to as many days after the last day. */
  events: RecEvent[];
  /** Days with a Teamwork booking (booked or attended), from the Monday of this week on. */
  bookings: RecBooking[];
  /** Sessions the athlete could book: eligible, visible, open capacity, not already booked. */
  slots: RecSlot[];
  /**
   * Present only when the owner's school-day rule has a time AND the athlete is linked to a
   * K to 12 school calendar. `daysOff` are that athlete's confirmed break and no-school days.
   */
  school?: { notBefore: string; daysOff: { date: string; label: string }[] } | null;
};

export type RecSession = { sessionId: string; title: string; startsAt: Date; endsAt: Date; openSpots: number };
export type Recommendation = {
  date: string;
  /** 1 is the best fit. */
  rank: number;
  /** One plain line, for example "Nothing else on that day, two days before Saturday's game." */
  reason: string;
  /** The day before a game, with the owner's primer switch on. Shown as the text label "Primer lift". */
  primer: boolean;
  /** Bookable sessions that fit, earliest first. Empty when nothing bookable fits that day. */
  sessions: RecSession[];
  /**
   * When no session fits: the part of the day that keeps the gap from outside events. Null when a
   * session fits, and also when the gap leaves no part of the day inside the hours sessions run.
   */
  windows: string | null;
};
export type RecWeek = { weekStart: string; target: number; booked: number; stillNeeded: number };
export type RecResult = {
  formula: typeof RECOMMENDATION_FORMULA;
  from: string;
  to: string;
  weeklyTarget: number;
  weeks: RecWeek[];
  recommendations: Recommendation[];
  /** Other sessions that also fit the rules, after the recommended days. */
  alternatives: Recommendation[];
  /** Days that were ruled out, and the rule that did it. */
  ruledOut: { date: string; reason: string }[];
};

const WEEKDAY = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const dayName = (ymd: string) => WEEKDAY[isoWeekday(ymd) - 1];
const COUNT_WORD = ["zero", "one", "two", "three", "four", "five", "six", "seven"];
const lower = (k: SeasonEventKind) => EVENT_KIND_LABEL[k].toLowerCase();
const isGame = (k: SeasonEventKind) => k === "game" || k === "tournament";

/** Pure. Same input, same output: every list is sorted on stable keys and no clock is read. */
export function recommendTrainingSlots(input: RecInput): RecResult {
  const { today, rules, tz } = input;
  const last = addDaysYmd(today, RECOMMENDATION_DAYS - 1);
  const eventsOn = new Map<string, RecEvent[]>();
  for (const e of [...input.events].sort((a, b) => a.date.localeCompare(b.date) || (a.startsAt?.getTime() ?? 0) - (b.startsAt?.getTime() ?? 0) || a.title.localeCompare(b.title))) {
    const list = eventsOn.get(e.date) ?? [];
    list.push(e);
    eventsOn.set(e.date, list);
  }
  const gymDays = new Set(input.bookings.map((b) => b.date));
  const picked = new Set<string>();
  const on = (d: string) => eventsOn.get(d) ?? [];
  const activity = (d: string) => on(d).filter((e) => isLoggableKind(e.kind));
  const active = (d: string) => activity(d).length > 0 || gymDays.has(d) || picked.has(d);
  const gameOn = (d: string) => on(d).find((e) => isGame(e.kind)) ?? null;
  const gameDays = new Set(input.events.filter((e) => isGame(e.kind)).map((e) => e.date));
  /** Schedule only: the day before a game, when the owner's switch is on. */
  const primer = (d: string) => rules.primerLift && isPrimerDay(gameDays, d);

  /** Days in a row with activity if a gym session were added on `d`. */
  const runWith = (d: string) => {
    let n = 1;
    for (let x = addDaysYmd(d, -1), i = 0; i < 30 && active(x); x = addDaysYmd(x, -1), i++) n++;
    for (let x = addDaysYmd(d, 1), i = 0; i < 30 && active(x); x = addDaysYmd(x, 1), i++) n++;
    return n;
  };

  const ruleOut = (d: string): string | null => {
    const game = gameOn(d);
    if (game) return `${EVENT_KIND_LABEL[game.kind]} day`;
    if (on(d).some((e) => e.kind === "rest")) return "Rest day";
    if (on(d).some((e) => e.kind === "travel")) return "Travel day";
    if (gymDays.has(d)) return "Already booked at Teamwork that day";
    const run = runWith(d);
    if (run > rules.maxDaysInARow) return `Would make ${run} days in a row with activity (the limit is ${rules.maxDaysInARow})`;
    return null;
  };

  // School-day rule. A school day is Monday to Friday and not a confirmed day off.
  const school = input.school ?? null;
  const dayOff = new Map((school?.daysOff ?? []).map((x) => [x.date, x.label]));
  const schoolDay = (d: string) => !!school && isoWeekday(d) <= 5 && !dayOff.has(d);
  const notBeforeText = school ? fmt(localToUtc(today, school.notBefore, tz), "h:mm a", tz) : "";
  /** Said on a weekday the rule would have applied to, had school been in. */
  const liftedNote = (d: string) => (school && isoWeekday(d) <= 5 && dayOff.has(d) ? ` No school that day (${dayOff.get(d)}), so daytime sessions are included.` : "");

  const span = (e: RecEvent) => (e.startsAt ? { from: e.startsAt.getTime(), to: (e.endsAt ?? new Date(e.startsAt.getTime() + ASSUMED_EVENT_MINUTES * 60_000)).getTime() } : null);
  const gapMs = rules.minGapHours * 3_600_000;
  const fits = (s: RecSlot) =>
    s.startsAt > input.now &&
    s.openSpots > 0 &&
    !(schoolDay(s.date) && fmt(s.startsAt, "HH:mm", tz) < school!.notBefore) &&
    activity(s.date).every((e) => {
      const t = span(e);
      if (!t) return true; // no time on the calendar: nothing to measure against
      return s.startsAt.getTime() >= t.to + gapMs || s.endsAt.getTime() <= t.from - gapMs;
    });
  const slotsOn = new Map<string, RecSlot[]>();
  for (const s of [...input.slots].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime() || a.sessionId.localeCompare(b.sessionId))) {
    if (s.date < today || s.date > last || !fits(s)) continue;
    const list = slotsOn.get(s.date) ?? [];
    list.push(s);
    slotsOn.set(s.date, list);
  }

  // The times of day sessions run in this window, from the sessions themselves (no opening hours
  // are assumed). A window outside them, such as "before 3:45 AM", is not a useful thing to say.
  const minuteOfDay = (at: Date) => {
    const [h, m] = fmt(at, "HH:mm", tz).split(":").map(Number);
    return h * 60 + m;
  };
  const sessionHours = input.slots.length ? { from: Math.min(...input.slots.map((s) => minuteOfDay(s.startsAt))), to: Math.max(...input.slots.map((s) => minuteOfDay(s.endsAt))) } : null;

  const windowsFor = (d: string): string | null => {
    const blocks = activity(d)
      .map(span)
      .filter((x): x is { from: number; to: number } => !!x)
      .sort((a, b) => a.from - b.from);
    const afterSchool = schoolDay(d) ? ` (a school day: not before ${notBeforeText})` : "";
    if (!blocks.length) return `${activity(d).length ? "Any time that leaves room around the day's other activity" : "Any time that day"}${afterSchool}`;
    const first = blocks[0].from - gapMs;
    const lastEnd = Math.max(...blocks.map((b) => b.to)) + gapMs;
    const t = (ms: number) => fmt(new Date(ms), "h:mm a", tz);
    const parts: string[] = [];
    if (localYmd(new Date(first), tz) === d && (!sessionHours || minuteOfDay(new Date(first)) > sessionHours.from)) parts.push(`before ${t(first)}`);
    if (localYmd(new Date(lastEnd), tz) === d && (!sessionHours || minuteOfDay(new Date(lastEnd)) < sessionHours.to)) parts.push(`after ${t(lastEnd)}`);
    // Null: the gap leaves no part of the day inside the hours sessions run.
    return parts.length ? `${parts.join(" or ").replace(/^b/, "B").replace(/^a/, "A")}${afterSchool}` : null;
  };

  /** No session to book, and the gap from outside events leaves none of the hours sessions run. */
  const noTimeLeft = (d: string): boolean => !(slotsOn.get(d) ?? []).length && windowsFor(d) === null;

  const reasonFor = (d: string): string => {
    const parts: string[] = [];
    const acts = activity(d);
    if (!acts.length) parts.push("Nothing else on that day");
    else {
      const names = [...new Set(acts.map((e) => lower(e.kind)))].join(" and ");
      const timed = acts.some((e) => e.startsAt);
      parts.push(timed ? (rules.minGapHours > 0 ? `Same day as ${names}, with at least ${rules.minGapHours} ${rules.minGapHours === 1 ? "hour" : "hours"} between` : `Same day as ${names}`) : `Same day as ${names} (no time on the calendar, so check the gap yourself)`);
    }
    if (primer(d)) {
      const game = gameOn(addDaysYmd(d, 1))!;
      return `${PRIMER_LABEL}: the day before ${dayName(addDaysYmd(d, 1))}'s ${lower(game.kind)}. ${parts[0]}.${liftedNote(d)}`;
    }
    for (let g = 1; g <= 6; g++) {
      const game = gameOn(addDaysYmd(d, g));
      if (!game) continue;
      const when = g === 1 ? "the day before" : `${COUNT_WORD[g]} days before`;
      parts.push(`${when} ${dayName(addDaysYmd(d, g))}'s ${lower(game.kind)}`);
      break;
    }
    return `${parts.join(", ")}.${liftedNote(d)}`;
  };

  const toRec = (d: string, rank: number): Recommendation => {
    const sessions = (slotsOn.get(d) ?? []).slice(0, MAX_SESSIONS_PER_DAY).map((s) => ({ sessionId: s.sessionId, title: s.title, startsAt: s.startsAt, endsAt: s.endsAt, openSpots: s.openSpots }));
    return { date: d, rank, reason: reasonFor(d), primer: primer(d), sessions, windows: sessions.length ? null : windowsFor(d) };
  };

  // Week by week (Monday to Sunday): how many gym sessions are still needed, then pick that many days.
  const weeks: RecWeek[] = [];
  const order: string[] = [];
  for (let w = startOfWeekYmd(today); w <= last; w = addDaysYmd(w, 7)) {
    const weekEnd = addDaysYmd(w, 6);
    const booked = [...gymDays].filter((d) => d >= w && d <= weekEnd).length;
    const stillNeeded = Math.max(0, input.weeklyTarget - booked);
    weeks.push({ weekStart: w, target: input.weeklyTarget, booked, stillNeeded });
    const days: string[] = [];
    for (let d = w < today ? today : w; d <= weekEnd && d <= last; d = addDaysYmd(d, 1)) days.push(d);
    for (let n = 0; n < stillNeeded; n++) {
      const gym = [...gymDays, ...picked];
      const candidates = days
        .filter((d) => !picked.has(d) && ruleOut(d) === null)
        .map((d) => ({
          d,
          // A day with a session to book comes first, then a primer day, then a day with nothing
          // else on. A primer day takes the "nothing else on" point too, so a practice that day
          // does not mark it down. A day with no time left to train goes below every other day.
          score: (noTimeLeft(d) ? -8 : 0) + ((slotsOn.get(d) ?? []).length ? 4 : 0) + (primer(d) ? 2 : 0) + (primer(d) || !activity(d).length ? 1 : 0),
          // Between equal days, the one furthest from other gym days, so sessions spread over the week.
          spread: gym.length ? Math.min(...gym.map((g) => Math.abs(daysBetween(g, d))), 7) : 7,
        }))
        .sort((a, b) => b.score - a.score || b.spread - a.spread || a.d.localeCompare(b.d));
      if (!candidates.length) break;
      picked.add(candidates[0].d);
      order.push(candidates[0].d);
    }
  }
  const recommendations = order.map((d, i) => toRec(d, i + 1));

  // Everything else in the 14 days: either it also fits (an alternative) or a rule ruled it out.
  const alsoFits: string[] = [];
  const ruledOut: { date: string; reason: string }[] = [];
  for (let d = today; d <= last; d = addDaysYmd(d, 1)) {
    if (picked.has(d)) continue;
    // `picked` days count as activity here too, so an alternative never breaks the days-in-a-row rule.
    const why = ruleOut(d);
    if (why) ruledOut.push({ date: d, reason: why });
    else if ((slotsOn.get(d) ?? []).length) alsoFits.push(d);
  }
  // Primer days first, then by date (the sort is stable and the list is already in date order).
  const alternatives = alsoFits
    .sort((a, b) => Number(primer(b)) - Number(primer(a)))
    .slice(0, MAX_ALTERNATIVES)
    .map((d, i) => toRec(d, recommendations.length + i + 1));
  return { formula: RECOMMENDATION_FORMULA, from: today, to: last, weeklyTarget: input.weeklyTarget, weeks, recommendations, alternatives, ruledOut };
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export type TrainingRecommendations = RecResult & {
  athleteId: string;
  target: WeeklyTarget;
  rules: RecommendationRules;
  /** False while the rules are still the sample values nobody has saved. */
  rulesSaved: boolean;
  /** Where a session id goes to be booked: the existing family or staff booking page. */
  bookingPath: (sessionId: string) => string;
  /** The existing "message the front desk" page for this athlete. */
  messageHref: string;
  /** True when at least one recommended day has no bookable session that fits. */
  needsFrontDesk: boolean;
  /** The school-day rule as it applies to this athlete, or null when it does not apply. */
  schoolRule: { notBefore: string } | null;
};

/**
 * Recommended training times for one athlete. Who may see the season calendar may see this
 * (profile.read on the athlete). Reads schedule data only; see the top of the file.
 */
export async function trainingRecommendations(tx: Tx, v: Viewer, athleteId: string, now = new Date()): Promise<TrainingRecommendations> {
  const access = await anywhereAccess(tx, v, athleteId);
  if (!access?.canSeeSeason) throw new AuthzError();
  const { settings, tz } = await orgCalendarSettings(tx, v.orgId);
  const rules = settings.rules;
  const target = await weeklyTargetFor(tx, v.orgId, athleteId, rules);
  const today = localYmd(now, tz);
  const last = addDaysYmd(today, RECOMMENDATION_DAYS - 1);
  const pad = rules.maxDaysInARow + 1;
  const from = addDaysYmd(startOfWeekYmd(today), -pad);
  const to = addDaysYmd(last, pad);

  const eventRows = await tx
    .select()
    .from(anywhereSeasonEvents)
    .where(and(eq(anywhereSeasonEvents.orgId, v.orgId), eq(anywhereSeasonEvents.athleteId, athleteId), lte(anywhereSeasonEvents.startsOn, to), gte(anywhereSeasonEvents.endsOn, from)));
  const events: RecEvent[] = eventRows.flatMap((e) => eventOccurrences(e, from, to).map((o) => ({ date: o.date, kind: o.kind, title: o.title ?? EVENT_KIND_LABEL[o.kind], startsAt: o.startsAt, endsAt: o.endsAt })));

  const windowStart = new Date(now.getTime() - (daysBetween(from, today) + 1) * 86_400_000);
  const windowEnd = new Date(now.getTime() + (RECOMMENDATION_DAYS + pad + 1) * 86_400_000);
  const booked = await tx
    .select({ startsAt: scheduleSessions.startsAt, sessionId: scheduleSessions.id, status: bookings.status })
    .from(bookings)
    .innerJoin(scheduleSessions, eq(scheduleSessions.id, bookings.sessionId))
    .where(
      and(
        eq(bookings.orgId, v.orgId),
        eq(bookings.athleteId, athleteId),
        inArray(bookings.status, ["booked", "attended", "waitlisted"]),
        ne(scheduleSessions.status, "cancelled"),
        gte(scheduleSessions.startsAt, windowStart),
        lte(scheduleSessions.startsAt, windowEnd),
      ),
    );
  const mine = new Set(booked.map((b) => b.sessionId));
  const gym: RecBooking[] = booked.filter((b) => b.status !== "waitlisted").map((b) => ({ date: localYmd(b.startsAt, tz) }));

  // Sessions this athlete could book through the existing flow: visible to families, scheduled,
  // inside the booking window, with room, not already theirs, and eligible.
  const bs = await bookingSettings(tx, v.orgId);
  const earliest = new Date(now.getTime() + (bs.familyBookingCutoffMinutes ?? 0) * 60_000);
  const horizonEnd = new Date(now.getTime() + (RECOMMENDATION_DAYS + 1) * 86_400_000);
  const latest = bs.bookingWindowDays != null ? new Date(Math.min(horizonEnd.getTime(), now.getTime() + bs.bookingWindowDays * 86_400_000)) : horizonEnd;
  const sessionRows = await tx
    .select({
      id: scheduleSessions.id,
      title: scheduleSessions.title,
      startsAt: scheduleSessions.startsAt,
      endsAt: scheduleSessions.endsAt,
      capacity: scheduleSessions.capacity,
      serviceTypeId: serviceTypes.id,
      serviceName: serviceTypes.name,
      eligibility: serviceTypes.eligibility,
      taken: sql<number>`(select count(*) from bookings b where b.session_id = ${scheduleSessions.id} and b.status in ('booked','attended','no_show'))::int`,
    })
    .from(scheduleSessions)
    .innerJoin(serviceTypes, eq(serviceTypes.id, scheduleSessions.serviceTypeId))
    .where(and(eq(scheduleSessions.orgId, v.orgId), eq(scheduleSessions.status, "scheduled"), ne(scheduleSessions.visibility, "private"), gte(scheduleSessions.startsAt, earliest), lte(scheduleSessions.startsAt, latest)))
    .orderBy(scheduleSessions.startsAt, scheduleSessions.id);
  const eligible = new Map<string, boolean>();
  const slots: RecSlot[] = [];
  for (const s of sessionRows) {
    if (mine.has(s.id) || s.capacity - s.taken <= 0) continue;
    const date = localYmd(s.startsAt, tz);
    if (date > last) continue;
    const key = `${s.serviceTypeId}:${date}`;
    if (!eligible.has(key)) eligible.set(key, (await checkEligibility(tx, { orgId: v.orgId, athleteId, serviceType: { eligibility: s.eligibility, name: s.serviceName }, at: s.startsAt, tz })).ok);
    if (!eligible.get(key)) continue;
    slots.push({ sessionId: s.id, title: s.title, date, startsAt: s.startsAt, endsAt: s.endsAt, openSpots: s.capacity - s.taken });
  }

  // The school-day rule: only with a time on file, and only for an athlete linked to a K to 12 calendar.
  let school: RecInput["school"] = null;
  if (rules.schoolDayNotBefore) {
    const days = (await schoolDaysFor(tx, v.orgId, [athleteId], today, last)).get(athleteId);
    if (days?.k12) school = { notBefore: rules.schoolDayNotBefore, daysOff: schoolDaysOff(days.spans, today, last) };
  }

  const result = recommendTrainingSlots({ today, now, tz, rules, weeklyTarget: target.sessions, events, bookings: gym, slots, school });
  const staff = isStaff(v);
  return {
    ...result,
    athleteId,
    target,
    rules,
    rulesSaved: settings.saved,
    bookingPath: (sessionId) => (staff ? `/schedule/sessions/${sessionId}` : `/schedule/classes/${sessionId}`),
    messageHref: `/messages/new?athlete=${athleteId}`,
    needsFrontDesk: result.recommendations.some((r) => !r.sessions.length),
    schoolRule: school ? { notBefore: school.notBefore } : null,
  };
}
