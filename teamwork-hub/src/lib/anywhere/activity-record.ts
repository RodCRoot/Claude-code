/**
 * "All activity": one record of everything an athlete is doing, so the athlete, the family and
 * the coaches read the same list.
 *
 * It stores nothing. Every line is read from rows that already exist:
 * - Teamwork sessions: gym load rows (session check-ins and finished workouts) and attended
 *   bookings that have no load row for that day;
 * - On Your Own sessions: their load rows;
 * - outside events (practice, games, tournaments, private training, school workouts): the
 *   calendar's event days, joined to the ONE load row an after-activity check or the old
 *   "How was practice?" form wrote for that event day.
 *
 * Load is the existing session load (minutes x effort, srpe_load_v1). The weekly numbers come
 * from the existing split by origin (`weeklyLoadByOrigin`, load_origin_v1). No new formula.
 *
 * Unknown stays unknown: an outside event nobody answered is listed as "Not answered", has no
 * minutes, no effort and no load, and is never counted as zero. A week's totals say how many
 * lines they could not count.
 *
 * Access: training.read on the athlete (the same right as session load). No health answer is
 * read here: hurt, soreness, tiredness and body spots stay on the check pages behind health.read.
 *
 * Watch and tracker workouts (src/lib/anywhere/device-workouts.ts) are read here too, as minutes
 * only:
 * - a workout attached to something on the record (an event day, a Teamwork session, a line a
 *   person typed) adds `watch` beside that line. It is not a line of its own and has no load row,
 *   so the activity is still counted once. What a person typed stays the line's minutes and effort;
 * - a workout that stands alone is its own line (recorded by the watch): minutes known, effort
 *   "Not answered" and load not known until a person rates it. That answer is ONE load row
 *   (source "device"), shown on this same line, never as a second one.
 * Heart rate and calories are never read here: they stay behind health.read on the watch pages.
 */
import { and, eq, gte, inArray, lte, ne } from "drizzle-orm";
import type { Tx } from "@/db";
import { activitySessions, anywhereAfterChecks, anywhereCalendarLinks, anywhereSeasonEvents, anywhereSeasons, anywhereSportLogs, bookings, deviceWorkouts, scheduleSessions, type AfterCheckParticipated } from "@/db/schema";
import { AuthzError, isStaff, requireOnAthlete, type Viewer } from "@/lib/authz/policy";
import { scopedAthletes } from "@/lib/science/access";
import { CHECKIN_LOAD_SOURCE, loadAlerts, loadEntriesFor, type LoadAlert, type LoadOrigin, type LoadRow } from "@/lib/science/load";
import { addDaysYmd, fmtTime, localDayBounds, localYmd, startOfWeekYmd } from "@/lib/time";
import { answerableFrom, reviewerFirstNames, reviewOf, type CheckReview } from "./after-check";
import { orgCalendarSettings } from "./calendar-settings";
import { anywhereAccess, EVENT_KIND_LABEL, isLoggableKind } from "./common";
import { weeklyLoadByOrigin } from "./load-split";
import { schoolDaysFor, weekSchoolTag } from "./school-calendars";
import { eventLabel, eventOccurrences } from "./season";
import { deviceRecordRows, type DeviceRecordRow } from "./device-workouts";

/** Where the activity happened. */
export type ActivitySource = "teamwork" | "on_your_own" | "outside" | "other";
export const ACTIVITY_SOURCE_LABEL: Record<ActivitySource, string> = { teamwork: "Teamwork", on_your_own: "On Your Own", outside: "Outside Teamwork", other: "Other" };

/**
 * How the line got into the record. "device" = a watch or tracker recorded it and nobody typed it.
 */
export type ActivityRecordedBy = "after_check" | "sport_log" | "session_check_in" | "workout" | "on_your_own" | "manual" | "attendance" | "device";
export const RECORDED_BY_LABEL: Record<ActivityRecordedBy, string> = {
  after_check: "After-activity check",
  sport_log: "Practice or game log",
  session_check_in: "Session check-in",
  workout: "Workout log",
  on_your_own: "On Your Own session",
  manual: "Entered by hand",
  attendance: "Attendance",
  device: "Watch or tracker",
};

/** Where a family or a coach opens one watch workout. */
export const watchWorkoutHref = (workoutId: string) => `/anywhere/devices/workout/${workoutId}`;

/** What a watch or tracker recorded for a line. Minutes only: never heart rate or calories. */
export type WatchBeside = {
  /** Sum over the workouts on this line. */
  minutes: number;
  count: number;
  /** "Apple Watch". */
  label: string;
  /** The first workout, for the link. */
  workoutId: string;
  href: string;
  /** True when the line IS the workout (it stands alone). False when the workout sits beside something else. */
  own: boolean;
  /** Standing alone while something that day could be the same activity: a person is asked "Was this your practice?". */
  asking: boolean;
};

export type ActivityStatus = "logged" | "not_answered" | "cancelled" | "did_not_go";

export type ActivityItem = {
  key: string;
  date: string;
  source: ActivitySource;
  /** Plain type: "Practice", "Game", "Teamwork session", ... */
  type: string;
  title: string;
  /** Team name, calendar label or "Teamwork". */
  from: string;
  /** null = not known. Never 0 for "not answered". */
  minutes: number | null;
  effort: number | null;
  /** minutes x effort, only where both exist. */
  load: number | null;
  status: ActivityStatus;
  recordedBy: ActivityRecordedBy | null;
  /** Outside events only: the event day this line belongs to. */
  eventId: string | null;
  checkId: string | null;
  /** Where to answer or open the check, when there is an event day. */
  checkHref: string | null;
  /** undefined = this line has no after-activity check to review. null = a check nobody has reviewed yet. */
  review: CheckReview | null | undefined;
  /** Watch or tracker minutes for this line. undefined = none. */
  watch?: WatchBeside;
};

export type SourceTotals = {
  /** Activities that happened and are on record (cancelled, did not go and not answered are not counted here). */
  count: number;
  /** Sum of known minutes. null when none is known. */
  minutes: number | null;
  /** Sum of known session loads. null when none is known. */
  load: number | null;
  /** Lines whose load is not known (not answered, or minutes or effort missing). */
  unknown: number;
};

export type ActivityWeek = {
  /** A short text tag when the week contains school days off for this athlete, e.g. "No school: Fall break (3 days)". Set by the loaders, not by the roll-up. */
  schoolTag?: string | null;
  weekStart: string;
  weekEnd: string;
  teamwork: SourceTotals;
  outside: SourceTotals;
  onYourOwn: SourceTotals;
  other: SourceTotals;
  activities: number;
  totalMinutes: number | null;
  totalLoad: number | null;
  /** Lines of the week with no known load. When above 0 the totals are "at least". */
  unknown: number;
  /** Outside load as a share of the week's known load (0 to 1). null when the week has no known load. */
  outsideShare: number | null;
  /** Outside event days that are over. */
  checksDue: number;
  /** Of those, how many have an answer (took part, cancelled or did not go). */
  checksAnswered: number;
  /** Answered checks a staff member has marked reviewed. */
  checksReviewed: number;
  /** Answered checks waiting for a coach. */
  checksUnreviewed: number;
  /** Minutes a watch or tracker recorded this week (every workout once). null when it recorded nothing. */
  watchMinutes: number | null;
  /** Watch workouts this week. */
  watchCount: number;
  /** Of those, how many stand alone and wait for "Was this your practice?". */
  watchAsking: number;
};

const emptyTotals = (): SourceTotals => ({ count: 0, minutes: null, load: null, unknown: 0 });
const ORIGIN_OF: Record<ActivitySource, LoadOrigin> = { teamwork: "gym", outside: "sport", on_your_own: "on_your_own", other: "other" };

/**
 * Pure: weekly roll-up of the record (Monday to Sunday). Loads come from `weeklyLoadByOrigin`,
 * the existing split, so a week's load here always equals what the load screen counts for the
 * same lines. Weeks with nothing have null totals, not zeros.
 */
export function rollUpWeeks(items: readonly ActivityItem[], fromYmd: string, toYmd: string): ActivityWeek[] {
  const happened = items.filter((i) => i.status === "logged" || i.status === "not_answered");
  const split = weeklyLoadByOrigin(happened.map((i) => ({ date: i.date, origin: ORIGIN_OF[i.source], load: i.load })), fromYmd, toYmd);
  return split.map((w) => {
    const weekEnd = addDaysYmd(w.weekStart, 6);
    const inWeek = items.filter((i) => i.date >= w.weekStart && i.date <= weekEnd && i.date >= fromYmd && i.date <= toYmd);
    const totals: Record<ActivitySource, SourceTotals> = { teamwork: emptyTotals(), outside: emptyTotals(), on_your_own: emptyTotals(), other: emptyTotals() };
    let totalMinutes: number | null = null;
    for (const i of inWeek) {
      if (i.status !== "logged" && i.status !== "not_answered") continue;
      const t = totals[i.source];
      if (i.status === "logged") t.count++;
      if (i.minutes != null) {
        t.minutes = (t.minutes ?? 0) + i.minutes;
        totalMinutes = (totalMinutes ?? 0) + i.minutes;
      }
      if (i.load == null) t.unknown++;
    }
    // Loads: the existing split. A source with no known load stays null, not 0.
    const known = (s: ActivitySource) => inWeek.some((i) => i.source === s && i.load != null);
    totals.teamwork.load = known("teamwork") ? w.gym : null;
    totals.outside.load = known("outside") ? w.sport : null;
    totals.on_your_own.load = known("on_your_own") ? w.onYourOwn : null;
    totals.other.load = known("other") ? w.other : null;
    const outsideDays = inWeek.filter((i) => i.source === "outside" && i.eventId);
    const answered = outsideDays.filter((i) => i.status !== "not_answered");
    const withCheck = inWeek.filter((i) => i.review !== undefined);
    const watched = inWeek.filter((i) => i.watch);
    return {
      weekStart: w.weekStart,
      weekEnd,
      teamwork: totals.teamwork,
      outside: totals.outside,
      onYourOwn: totals.on_your_own,
      other: totals.other,
      activities: totals.teamwork.count + totals.outside.count + totals.on_your_own.count + totals.other.count,
      totalMinutes,
      totalLoad: w.total,
      unknown: w.unknownSessions,
      outsideShare: w.total != null && w.total > 0 ? w.sport / w.total : null,
      checksDue: outsideDays.length,
      checksAnswered: answered.length,
      checksReviewed: withCheck.filter((i) => i.review).length,
      checksUnreviewed: withCheck.filter((i) => i.review === null).length,
      watchMinutes: watched.length ? watched.reduce((n, i) => n + i.watch!.minutes, 0) : null,
      watchCount: watched.reduce((n, i) => n + i.watch!.count, 0),
      watchAsking: watched.filter((i) => i.watch!.asking).length,
    };
  });
}

/** Read the record for one athlete. No access check: callers have done it. */
async function recordFor(tx: Tx, orgId: string, athleteId: string, range: { from: string; to: string }, now: Date, tz: string): Promise<ActivityItem[]> {
  return (await recordsFor(tx, orgId, [athleteId], range, now, tz)).get(athleteId) ?? [];
}

/** The same for many athletes, with one set of queries for all of them. Athletes with nothing on record are absent from the map. */
async function recordsFor(tx: Tx, orgId: string, athleteIds: readonly string[], range: { from: string; to: string }, now: Date, tz: string): Promise<Map<string, ActivityItem[]>> {
  const today = localYmd(now, tz);
  const from = range.from;
  const to = range.to > today ? today : range.to;
  const ids = [...athleteIds];
  const result = new Map<string, ActivityItem[]>();
  if (to < from || !ids.length) return result;
  const [load, acts, logs, checks, eventRows, attended] = [
    await loadEntriesFor(tx, orgId, ids, from, to),
    await tx.select({ id: activitySessions.id, athleteId: activitySessions.athleteId, source: activitySessions.source }).from(activitySessions).where(and(eq(activitySessions.orgId, orgId), inArray(activitySessions.athleteId, ids), gte(activitySessions.activityDate, from), lte(activitySessions.activityDate, to))),
    await tx.select().from(anywhereSportLogs).where(and(eq(anywhereSportLogs.orgId, orgId), inArray(anywhereSportLogs.athleteId, ids), gte(anywhereSportLogs.occurrenceDate, from), lte(anywhereSportLogs.occurrenceDate, to))),
    await tx.select().from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.orgId, orgId), inArray(anywhereAfterChecks.athleteId, ids), gte(anywhereAfterChecks.occurrenceDate, from), lte(anywhereAfterChecks.occurrenceDate, to))),
    await tx
      .select({ e: anywhereSeasonEvents, team: anywhereSeasons.teamName, link: anywhereCalendarLinks.label })
      .from(anywhereSeasonEvents)
      .leftJoin(anywhereSeasons, eq(anywhereSeasons.id, anywhereSeasonEvents.seasonId))
      .leftJoin(anywhereCalendarLinks, eq(anywhereCalendarLinks.id, anywhereSeasonEvents.calendarLinkId))
      .where(and(eq(anywhereSeasonEvents.orgId, orgId), inArray(anywhereSeasonEvents.athleteId, ids), lte(anywhereSeasonEvents.startsOn, to), gte(anywhereSeasonEvents.endsOn, from))),
    await tx
      .select({ id: bookings.id, athleteId: bookings.athleteId, title: scheduleSessions.title, startsAt: scheduleSessions.startsAt })
      .from(bookings)
      .innerJoin(scheduleSessions, eq(scheduleSessions.id, bookings.sessionId))
      .where(and(eq(bookings.orgId, orgId), eq(scheduleSessions.orgId, orgId), inArray(bookings.athleteId, ids), eq(bookings.status, "attended"), ne(scheduleSessions.status, "cancelled"), gte(scheduleSessions.startsAt, localDayBounds(from, tz).start), lte(scheduleSessions.startsAt, localDayBounds(to, tz).end))),
  ];
  const reviewers = await reviewerFirstNames(tx, orgId, checks.map((c) => c.reviewedBy));
  // Few athletes have a watch: those are read one at a time.
  const wearers = await tx.selectDistinct({ id: deviceWorkouts.athleteId }).from(deviceWorkouts).where(and(eq(deviceWorkouts.orgId, orgId), inArray(deviceWorkouts.athleteId, ids), gte(deviceWorkouts.localDate, from), lte(deviceWorkouts.localDate, to)));
  const watchOf = new Map<string, DeviceRecordRow[]>();
  for (const w of wearers) watchOf.set(w.id, await deviceRecordRows(tx, orgId, w.id, from, to, tz));
  const by = { acts: Map.groupBy(acts, (r) => r.athleteId), logs: Map.groupBy(logs, (r) => r.athleteId), checks: Map.groupBy(checks, (r) => r.athleteId), events: Map.groupBy(eventRows, (r) => r.e.athleteId), attended: Map.groupBy(attended, (r) => r.athleteId) };
  for (const id of new Set([load, by.acts, by.logs, by.checks, by.events, by.attended, watchOf].flatMap((m) => [...m.keys()]))) {
    const items = await assembleRecord(tx, orgId, {
      load: load.get(id) ?? [],
      acts: by.acts.get(id) ?? [],
      logs: by.logs.get(id) ?? [],
      checks: by.checks.get(id) ?? [],
      eventRows: by.events.get(id) ?? [],
      attended: by.attended.get(id) ?? [],
      watch: watchOf.get(id) ?? [],
      reviewers,
      from,
      to,
      now,
      tz,
    });
    if (items.length) result.set(id, items);
  }
  return result;
}

type RecordParts = {
  load: LoadRow[];
  acts: { id: string; source: string | null }[];
  logs: (typeof anywhereSportLogs.$inferSelect)[];
  checks: (typeof anywhereAfterChecks.$inferSelect)[];
  eventRows: { e: typeof anywhereSeasonEvents.$inferSelect; team: string | null; link: string | null }[];
  attended: { id: string; title: string; startsAt: Date }[];
  watch: DeviceRecordRow[];
  reviewers: Awaited<ReturnType<typeof reviewerFirstNames>>;
  from: string;
  to: string;
  now: Date;
  tz: string;
};

/** One athlete's rows into one list of lines. Only watch workouts can need another query. */
async function assembleRecord(tx: Tx, orgId: string, { load, acts, logs, checks, eventRows, attended, watch, reviewers, from, to, now, tz }: RecordParts): Promise<ActivityItem[]> {
  // The load row a person's rating wrote for a watch entry is shown on that entry's line, not as a line of its own.
  const ownLoadOf = new Map(watch.filter((d) => d.ownLoadId).map((d) => [d.ownLoadId!, d]));
  const watchedDays = new Set(watch.filter((d) => d.target?.kind === "event").map((d) => `${d.target!.id}:${d.target!.date}`));
  const actSource = new Map(acts.map((a) => [a.id, a.source]));
  const logByActivity = new Map(logs.map((l) => [l.activitySessionId, l]));
  const checkByLog = new Map(checks.filter((c) => c.sportLogId).map((c) => [c.sportLogId!, c]));
  const checkByDay = new Map(checks.filter((c) => c.eventId).map((c) => [`${c.eventId}:${c.occurrenceDate}`, c]));
  const events = new Map(eventRows.map((r) => [r.e.id, r]));
  const href = (eventId: string | null, date: string) => (eventId ? `/anywhere/check/${eventId}/${date}` : null);
  const items: ActivityItem[] = [];
  const coveredDays = new Set<string>();
  const gymDays = new Set<string>();

  for (const row of load) {
    if (row.kind === "rest") continue;
    if (row.source === "activity" && ownLoadOf.has(row.id)) continue;
    const log = row.source === "activity" ? logByActivity.get(row.id) : undefined;
    if (log) {
      const check = checkByLog.get(log.id) ?? (log.eventId ? checkByDay.get(`${log.eventId}:${log.occurrenceDate}`) : undefined);
      const ev = log.eventId ? events.get(log.eventId) : undefined;
      const kind = check?.kind ?? ev?.e.kind ?? log.kind;
      if (log.eventId) coveredDays.add(`${log.eventId}:${log.occurrenceDate}`);
      items.push({
        key: `a:${row.id}`,
        date: row.date,
        source: "outside",
        type: EVENT_KIND_LABEL[kind as keyof typeof EVENT_KIND_LABEL] ?? "Activity",
        title: check?.title ?? (ev ? eventLabel(ev.e) : EVENT_KIND_LABEL[kind as keyof typeof EVENT_KIND_LABEL] ?? "Activity"),
        from: ev?.team ?? ev?.link ?? "",
        minutes: row.durationMin,
        effort: row.rpe,
        load: row.load,
        status: "logged",
        recordedBy: check ? "after_check" : "sport_log",
        eventId: log.eventId,
        checkId: check?.id ?? null,
        checkHref: href(log.eventId, log.occurrenceDate),
        review: check ? reviewOf(check, reviewers) : undefined,
      });
      continue;
    }
    const source: ActivitySource = row.origin === "gym" ? "teamwork" : row.origin === "sport" ? "outside" : row.origin === "on_your_own" ? "on_your_own" : "other";
    if (source === "teamwork") gymDays.add(row.date);
    const actSrc = row.source === "activity" ? actSource.get(row.id) : null;
    const recordedBy: ActivityRecordedBy = row.source === "workout" ? "workout" : actSrc === CHECKIN_LOAD_SOURCE ? "session_check_in" : actSrc === "on_your_own" ? "on_your_own" : "manual";
    items.push({
      key: `${row.source === "workout" ? "w" : "a"}:${row.id}`,
      date: row.date,
      source,
      type: source === "teamwork" ? "Teamwork session" : source === "on_your_own" ? "On Your Own session" : row.kind === "practice" ? "Practice" : row.kind === "game" ? "Game" : row.kind === "conditioning" ? "Conditioning" : "Activity",
      title: row.source === "workout" ? row.label.replace(/^Workout: /, "") : source === "teamwork" ? "Teamwork session" : source === "on_your_own" ? "On Your Own session" : (row.notes ?? ""),
      from: source === "teamwork" || source === "on_your_own" ? "Teamwork" : "",
      minutes: row.durationMin,
      effort: row.rpe,
      load: row.load,
      status: "logged",
      recordedBy,
      eventId: null,
      checkId: null,
      checkHref: null,
      review: undefined,
    });
  }

  // A check that says "cancelled" or "I did not go": on the record as answered, with no load.
  for (const c of checks) {
    if (c.participated === "yes") continue;
    if (c.eventId) coveredDays.add(`${c.eventId}:${c.occurrenceDate}`);
    const ev = c.eventId ? events.get(c.eventId) : undefined;
    items.push({
      key: `c:${c.id}`,
      date: c.occurrenceDate,
      source: "outside",
      type: EVENT_KIND_LABEL[c.kind],
      title: c.title,
      from: ev?.team ?? ev?.link ?? "",
      minutes: null,
      effort: null,
      load: null,
      status: c.participated as Exclude<AfterCheckParticipated, "yes">,
      recordedBy: "after_check",
      eventId: c.eventId,
      checkId: c.id,
      checkHref: href(c.eventId, c.occurrenceDate),
      review: reviewOf(c, reviewers),
    });
  }

  // Outside event days that are over and that nobody answered: listed, and unknown.
  for (const r of eventRows) {
    if (!isLoggableKind(r.e.kind)) continue;
    for (const o of eventOccurrences(r.e, from, to)) {
      if (coveredDays.has(`${o.eventId}:${o.date}`)) continue;
      // Not over yet: listed only when a watch already recorded it (so that recording has a line to sit beside).
      if (answerableFrom(o, tz) > now && !watchedDays.has(`${o.eventId}:${o.date}`)) continue;
      items.push({
        key: `e:${o.eventId}:${o.date}`,
        date: o.date,
        source: "outside",
        type: EVENT_KIND_LABEL[r.e.kind],
        title: eventLabel(r.e),
        from: r.team ?? r.link ?? "",
        minutes: null,
        effort: null,
        load: null,
        status: "not_answered",
        recordedBy: null,
        eventId: o.eventId,
        checkId: null,
        checkHref: href(o.eventId, o.date),
        review: undefined,
      });
    }
  }

  // An attended Teamwork booking on a day with no gym load row: the session happened, effort unknown.
  for (const b of attended) {
    const date = localYmd(b.startsAt, tz);
    if (gymDays.has(date)) continue;
    gymDays.add(date);
    items.push({ key: `b:${b.id}`, date, source: "teamwork", type: "Teamwork session", title: b.title, from: "Teamwork", minutes: null, effort: null, load: null, status: "logged", recordedBy: "attendance", eventId: null, checkId: null, checkHref: null, review: undefined });
  }

  if (watch.length) await addWatch(tx, orgId, tz, items, watch, load);

  return items.sort((a, b) => b.date.localeCompare(a.date) || a.key.localeCompare(b.key));
}

/**
 * Put each watch workout where it belongs: beside the line it is attached to, or on a line of its
 * own. A workout whose line cannot be found (the event moved, or was answered "did not go") is
 * shown on its own rather than dropped, so nothing a watch recorded goes missing from the record.
 */
async function addWatch(tx: Tx, orgId: string, tz: string, items: ActivityItem[], watch: readonly DeviceRecordRow[], load: readonly { id: string; source: "activity" | "workout"; durationMin: number | null; rpe: number | null; load: number | null }[]) {
  const beside = (item: ActivityItem, d: DeviceRecordRow) => {
    item.watch = item.watch
      ? { ...item.watch, minutes: item.watch.minutes + d.minutes, count: item.watch.count + 1 }
      : { minutes: d.minutes, count: 1, label: d.providerLabel, workoutId: d.id, href: watchWorkoutHref(d.id), own: false, asking: false };
  };
  const bookingIds = watch.filter((d) => d.target?.kind === "booking").map((d) => d.target!.id);
  const booked = bookingIds.length
    ? await tx.select({ id: bookings.id, title: scheduleSessions.title, startsAt: scheduleSessions.startsAt }).from(bookings).innerJoin(scheduleSessions, eq(scheduleSessions.id, bookings.sessionId)).where(and(eq(bookings.orgId, orgId), inArray(bookings.id, bookingIds)))
    : [];
  for (const d of watch) {
    const t = d.target;
    let line: ActivityItem | undefined;
    if (t?.kind === "event") line = items.find((i) => i.eventId === t.id && i.date === t.date && (i.status === "logged" || i.status === "not_answered"));
    else if (t?.kind === "activity") line = items.find((i) => i.key === `a:${t.id}`);
    else if (t?.kind === "workout") line = items.find((i) => i.key === `w:${t.id}`);
    else if (t?.kind === "booking") {
      const b = booked.find((x) => x.id === t.id);
      if (b) {
        const date = localYmd(b.startsAt, tz);
        line = items.find((i) => i.key === `b:${b.id}`) ?? items.find((i) => i.source === "teamwork" && i.date === date);
        if (!line) {
          // Booked, not marked attended, nothing typed: the watch is the only record that the session happened.
          line = { key: `b:${b.id}`, date, source: "teamwork", type: "Teamwork session", title: b.title, from: "Teamwork", minutes: null, effort: null, load: null, status: "logged", recordedBy: "device", eventId: null, checkId: null, checkHref: null, review: undefined };
          items.push(line);
        }
      }
    }
    if (line) {
      beside(line, d);
      continue;
    }
    const own = d.ownLoadId ? load.find((r) => r.source === "activity" && r.id === d.ownLoadId) : undefined;
    items.push({
      key: `d:${d.id}`,
      date: d.date,
      source: "outside",
      type: d.typeLabel,
      title: `${d.typeLabel}, ${fmtTime(d.startedAt, tz)} to ${fmtTime(d.endedAt, tz)}`,
      from: d.providerLabel,
      minutes: d.minutes,
      effort: own?.rpe ?? null,
      load: own?.load ?? null,
      status: "logged",
      recordedBy: "device",
      eventId: null,
      checkId: null,
      checkHref: null,
      review: undefined,
      watch: { minutes: d.minutes, count: 1, label: d.providerLabel, workoutId: d.id, href: watchWorkoutHref(d.id), own: true, asking: d.asking },
    });
  }
}

export type AthleteActivity = { athleteId: string; firstName: string; tz: string; today: string; from: string; to: string; items: ActivityItem[]; weeks: ActivityWeek[]; /** May this viewer mark checks reviewed (staff with training.write)? */ canReview: boolean; canAnswer: boolean };

export const ACTIVITY_MAX_DAYS = 92;

/**
 * Everything on record for one athlete between two local dates (at most 92 days, never past
 * today), newest first, with the weekly roll-up. Needs training.read on the athlete.
 */
export async function athleteActivity(tx: Tx, v: Viewer, athleteId: string, range: { from: string; to: string }, now = new Date()): Promise<AthleteActivity> {
  await requireOnAthlete(tx, v, athleteId, "training.read");
  const { tz } = await orgCalendarSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const access = await anywhereAccess(tx, v, athleteId, today);
  if (!access?.canSeeTraining) throw new AuthzError();
  const to = range.to > today ? today : range.to;
  const from = range.from > to ? to : range.from < addDaysYmd(to, -(ACTIVITY_MAX_DAYS - 1)) ? addDaysYmd(to, -(ACTIVITY_MAX_DAYS - 1)) : range.from;
  const items = await recordFor(tx, v.orgId, athleteId, { from, to }, now, tz);
  const weeks = rollUpWeeks(items, from, to).reverse();
  const spans = (await schoolDaysFor(tx, v.orgId, [athleteId], startOfWeekYmd(from), addDaysYmd(startOfWeekYmd(to), 6))).get(athleteId)?.spans ?? [];
  for (const w of weeks) w.schoolTag = weekSchoolTag(spans, w.weekStart);
  return { athleteId, firstName: access.firstName, tz, today, from, to, items, weeks, canReview: isStaff(v) && access.caps.has("training.write"), canAnswer: access.canLog || access.canFinishSession };
}

export type WorkloadRow = {
  athleteId: string;
  name: string;
  thisWeek: ActivityWeek;
  lastWeek: ActivityWeek;
  /** Answered checks no coach has marked reviewed, in the two weeks shown. */
  unreviewed: number;
  /** The existing load flag for this athlete (acwr_rolling_v1 against the organization's limits), if any. */
  flag: LoadAlert["kind"] | null;
};

export type WorkloadBoard = { today: string; weekStart: string; lastWeekStart: string; rows: WorkloadRow[]; /** Athletes in scope with nothing on record in the two weeks (not listed). */ quiet: number };

/**
 * Coach workload board: one row per athlete in the viewer's training scope, for this week and
 * last week. Staff only. The load flag is the existing one (`loadAlerts`); this adds no rule.
 */
export async function workloadBoard(tx: Tx, v: Viewer, now = new Date()): Promise<WorkloadBoard> {
  if (!isStaff(v)) throw new AuthzError();
  // The scope comes from policy.ts (accessibleAthleteIds inside scopedAthletes): only athletes this staff member may read training data for.
  const scoped = await scopedAthletes(tx, v, "training.read");
  const { tz } = await orgCalendarSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const weekStart = startOfWeekYmd(today);
  const lastWeekStart = addDaysYmd(weekStart, -7);
  const alerts = new Map((await loadAlerts(tx, v, today)).map((a) => [a.athleteId, a.kind]));
  const school = await schoolDaysFor(tx, v.orgId, scoped.map((a) => a.id), lastWeekStart, addDaysYmd(weekStart, 6));
  const rows: WorkloadRow[] = [];
  let quiet = 0;
  const records = await recordsFor(tx, v.orgId, scoped.map((a) => a.id), { from: lastWeekStart, to: today }, now, tz);
  for (const a of scoped) {
    const items = records.get(a.id);
    if (!items) {
      quiet++;
      continue;
    }
    const weeks = rollUpWeeks(items, lastWeekStart, today);
    const lastWeek = weeks.find((w) => w.weekStart === lastWeekStart)!;
    const thisWeek = weeks.find((w) => w.weekStart === weekStart)!;
    const spans = school.get(a.id)?.spans ?? [];
    thisWeek.schoolTag = weekSchoolTag(spans, weekStart);
    lastWeek.schoolTag = weekSchoolTag(spans, lastWeekStart);
    rows.push({ athleteId: a.id, name: a.name, thisWeek, lastWeek, unreviewed: thisWeek.checksUnreviewed + lastWeek.checksUnreviewed, flag: alerts.get(a.id) ?? null });
  }
  return { today, weekStart, lastWeekStart, rows, quiet };
}

export type BoardSort = "name" | "load" | "minutes" | "outside" | "unanswered" | "unreviewed";
export const BOARD_SORTS: readonly BoardSort[] = ["name", "load", "minutes", "outside", "unanswered", "unreviewed"];

/** Pure: sort the board. Unknown values go last, whatever the direction of the known ones. */
export function sortBoard(rows: readonly WorkloadRow[], by: BoardSort): WorkloadRow[] {
  const num = (r: WorkloadRow): number | null =>
    by === "load" ? r.thisWeek.totalLoad : by === "minutes" ? r.thisWeek.totalMinutes : by === "outside" ? r.thisWeek.outsideShare : by === "unanswered" ? r.thisWeek.checksDue - r.thisWeek.checksAnswered + (r.lastWeek.checksDue - r.lastWeek.checksAnswered) : by === "unreviewed" ? r.unreviewed : null;
  return [...rows].sort((a, b) => {
    if (by === "name") return a.name.localeCompare(b.name);
    const x = num(a);
    const y = num(b);
    if (x === null && y === null) return a.name.localeCompare(b.name);
    if (x === null) return 1;
    if (y === null) return -1;
    return y - x || a.name.localeCompare(b.name);
  });
}
