/**
 * device_workout_match_v1 (pure): does a watch workout belong to something already on the record?
 *
 * One activity must be counted once. A workout recorded on a watch during a practice is the same
 * activity as the practice on the calendar, so it is attached to that practice and adds facts
 * beside it. It never becomes a second entry.
 *
 * The rule, on the facility-local day the workout started:
 * - A "timed" item has a start and an end: an outside event (practice, game, tournament, private
 *   training, school workout) with both times, or a Teamwork session the athlete is booked into
 *   or attended.
 * - The workout "overlaps substantially" with a timed item when the time they share is at least
 *   half of the shorter of the two, and at least five minutes. (Half of the shorter one: a watch
 *   started twenty minutes into a two-hour practice still matches, and a ten-minute walk does not
 *   swallow a ninety-minute practice it happens to touch.)
 * - Attached automatically ONLY when exactly one timed item overlaps substantially, and no event
 *   that has a start and no end could be the same stretch of time (see the next point).
 * - Never attached automatically, only offered to a person ("Was this your practice?"):
 *   - an event with a start and no end, when its assumed length (the same two hours the calendar
 *     already assumes) overlaps substantially. One of these also stops an automatic match, because
 *     it is a second thing at the same time of day;
 *   - an event with no time at all;
 *   - a line a person typed that day (a practice or game logged by hand, an On Your Own session, a
 *     Teamwork load row on a day with no booking).
 *   With two or more timed items overlapping, the Hub asks and waits as well.
 * - Something with no time does not stop an automatic match. A workout that sits squarely inside
 *   the one practice on the calendar belongs to that practice, even if a Teamwork session is also
 *   on record for that day. An attached workout never adds load, so this cannot count anything
 *   twice; a person can still say "no, it was something else".
 *
 * Nothing here reads heart rate, calories or any health value.
 */

export const MATCH_MIN_OVERLAP_SHARE = 0.5;
export const MATCH_MIN_OVERLAP_SECONDS = 300;

export type MatchWindow = { startedAt: Date; endedAt: Date };

/** What a workout can be attached to. */
export type MatchTargetKind = "event" | "booking" | "activity" | "workout";

export type MatchCandidate = {
  kind: MatchTargetKind;
  /** Event id, booking id, activity_sessions id or workouts id. */
  id: string;
  /** Local day. For an event, the event day. */
  date: string;
  /** Plain words for a person: "Practice", "Teamwork session", ... */
  type: string;
  title: string;
  /** Team, calendar label or "Teamwork". May be empty. */
  from: string;
  startsAt: Date | null;
  endsAt: Date | null;
  /** For an event with a start and no end: the end the calendar assumes. Used only to decide whether to ask. */
  assumedEndsAt?: Date | null;
  /** Extra words for a line somebody typed: "Entered by hand, 90 min". */
  note?: string;
};

export const candidateKey = (c: Pick<MatchCandidate, "kind" | "id" | "date">) => `${c.kind}:${c.id}:${c.date}`;

/** Seconds two windows share. 0 when they do not touch. */
export function overlapSeconds(a: MatchWindow, b: MatchWindow): number {
  const start = Math.max(a.startedAt.getTime(), b.startedAt.getTime());
  const end = Math.min(a.endedAt.getTime(), b.endedAt.getTime());
  return end > start ? Math.round((end - start) / 1000) : 0;
}

/** The share of the shorter window that both cover (0 to 1). */
export function overlapShare(a: MatchWindow, b: MatchWindow): number {
  const shorter = Math.min(a.endedAt.getTime() - a.startedAt.getTime(), b.endedAt.getTime() - b.startedAt.getTime()) / 1000;
  return shorter > 0 ? overlapSeconds(a, b) / shorter : 0;
}

export function overlapsSubstantially(a: MatchWindow, b: MatchWindow): boolean {
  const shared = overlapSeconds(a, b);
  return shared >= MATCH_MIN_OVERLAP_SECONDS && overlapShare(a, b) >= MATCH_MIN_OVERLAP_SHARE;
}

export type MatchDecision = {
  /** Set only when the rule attaches on its own. */
  auto: MatchCandidate | null;
  /** What to ask a person about ("Was this your practice?"). Empty when `auto` is set or nothing on the day could be the same activity. */
  offers: MatchCandidate[];
};

const isTimed = (c: MatchCandidate): c is MatchCandidate & { startsAt: Date; endsAt: Date } => !!c.startsAt && !!c.endsAt && c.endsAt > c.startsAt;

/** Sorted so the same input always asks in the same order: timed items by start, then the rest. */
const byStart = (a: MatchCandidate, b: MatchCandidate) => (a.startsAt?.getTime() ?? Number.MAX_SAFE_INTEGER) - (b.startsAt?.getTime() ?? Number.MAX_SAFE_INTEGER) || candidateKey(a).localeCompare(candidateKey(b));

/**
 * Decide for one workout. `candidates` is everything on the athlete's record for the local day
 * the workout started; items on other days are ignored.
 */
export function decideMatch(workout: MatchWindow & { localDate: string }, candidates: readonly MatchCandidate[]): MatchDecision {
  const sameDay = candidates.filter((c) => c.date === workout.localDate);
  const strong: MatchCandidate[] = [];
  const assumed: MatchCandidate[] = [];
  const untimed: MatchCandidate[] = [];
  for (const c of sameDay) {
    if (isTimed(c)) {
      // Only events and bookings carry real times; a typed line never does.
      if (overlapsSubstantially(workout, { startedAt: c.startsAt, endedAt: c.endsAt })) strong.push(c);
      continue;
    }
    if (c.kind === "event" && c.startsAt) {
      // A start and no end: never attached automatically; asked about when the assumed window overlaps.
      const end = c.assumedEndsAt ?? null;
      if (end && overlapsSubstantially(workout, { startedAt: c.startsAt, endedAt: end })) assumed.push(c);
      continue;
    }
    // No time at all (an untimed event, or a line somebody typed): it could be anywhere in the day.
    untimed.push(c);
  }
  if (strong.length === 1 && assumed.length === 0) return { auto: strong[0], offers: [] };
  return { auto: null, offers: [...strong, ...assumed, ...untimed].sort(byStart) };
}

/**
 * Is a match the rule made earlier still right? It stays as long as its target is still on the
 * record for that day and, when the target has times, still overlaps substantially. New
 * ambiguity alone (a second calendar listing the same practice) does not undo it, so a workout
 * that was counted with its practice is not split off again by a sync.
 */
export function autoMatchStillHolds(workout: MatchWindow & { localDate: string }, target: { kind: MatchTargetKind; id: string; date: string }, candidates: readonly MatchCandidate[]): boolean {
  const c = candidates.find((x) => x.kind === target.kind && x.id === target.id && x.date === target.date);
  if (!c || c.date !== workout.localDate) return false;
  return isTimed(c) ? overlapsSubstantially(workout, { startedAt: c.startsAt, endedAt: c.endsAt }) : false;
}

/**
 * Two recordings of the same stretch of time (two apps on the phone each saved the workout) are
 * one activity: the later-received one is kept as a duplicate of the first and is never listed,
 * matched, rated or counted on its own. Same overlap rule as above.
 */
export const isDuplicateRecording = (a: MatchWindow, b: MatchWindow) => overlapsSubstantially(a, b);
