import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, ne } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import {
  activitySessions,
  anywhereAfterChecks,
  anywhereCalendarLinks,
  anywhereSeasonEvents,
  anywhereSeasons,
  anywhereSportLogs,
  athletes,
  bookings,
  deviceWorkouts,
  scheduleSessions,
  type DeviceActivityType,
  type DeviceMatchState,
  type DeviceProvider,
} from "@/db/schema";
import { AuthzError, requireOnAthlete, type Viewer } from "@/lib/authz/policy";
import { audit } from "@/lib/audit";
import { UserError } from "@/lib/actions";
import { srpeLoad } from "@/lib/science/formulas";
import { loadEntries } from "@/lib/science/load";
import { addDaysYmd, fmtTime, localDayBounds, localYmd } from "@/lib/time";
import { afterCheckSections } from "./after-check";
import { actorOf, anywhereAccess, EVENT_KIND_LABEL, isLoggableKind } from "./common";
import { DEVICE_ACTIVITY_LABEL, DEVICE_DECISION_MAX_DAYS_BACK, DEVICE_LOAD_SOURCE, DEVICE_PROVIDER_LABEL, orgDeviceSettings, workoutMinutes } from "./device-common";
import { autoMatchStillHolds, candidateKey, decideMatch, isDuplicateRecording, type MatchCandidate, type MatchTargetKind } from "./device-match";
import { NO_TARGET } from "./device-reconcile";
import { ASSUMED_EVENT_MINUTES } from "./recommend";
import { eventLabel, eventOccurrences, loadKindsFor } from "./season";

/**
 * Watch and tracker workouts on the record: matching them to what is already there, the three
 * things a person can do with one (attach it, say it was something else, rate its effort), and
 * what each viewer may read.
 *
 * Nothing is counted twice:
 * - a workout attached to an event day, a Teamwork booking or a line somebody typed NEVER has a
 *   load row of its own. It only adds "Watch: 58 min" beside what is there;
 * - a workout that stands alone has no load until a person rates its effort. That answer writes
 *   ONE `activity_sessions` row (source "device", minutes from the watch, effort typed);
 * - when a rated workout is attached later, its own row either becomes the event day's one load
 *   row (the event had none) or is removed (the event, session or typed line keeps its own);
 * - two recordings of the same stretch of time are one workout (`duplicateOfId`).
 *
 * A sync never changes what a person decided: `person` and `detached` are left alone, and a
 * workout a person rated is never attached by the rule. It is offered to a person instead.
 *
 * Read access: type, times, minutes and distance follow training.read. Heart rate and calories
 * follow health.read and are `undefined` for anyone without it.
 */

export type DeviceWorkoutRow = typeof deviceWorkouts.$inferSelect;
export type MatchTarget = { kind: MatchTargetKind; id: string; date: string };

export function targetOf(w: Pick<DeviceWorkoutRow, "matchState" | "matchedEventId" | "matchedEventDate" | "matchedBookingId" | "matchedActivitySessionId" | "matchedWorkoutId" | "localDate">): MatchTarget | null {
  if (w.matchState !== "auto" && w.matchState !== "person") return null;
  if (w.matchedEventId && w.matchedEventDate) return { kind: "event", id: w.matchedEventId, date: w.matchedEventDate };
  if (w.matchedBookingId) return { kind: "booking", id: w.matchedBookingId, date: w.localDate };
  if (w.matchedActivitySessionId) return { kind: "activity", id: w.matchedActivitySessionId, date: w.localDate };
  if (w.matchedWorkoutId) return { kind: "workout", id: w.matchedWorkoutId, date: w.localDate };
  return null;
}

const targetColumns = (t: MatchTarget) => ({
  ...NO_TARGET,
  ...(t.kind === "event" ? { matchedEventId: t.id, matchedEventDate: t.date } : t.kind === "booking" ? { matchedBookingId: t.id } : t.kind === "activity" ? { matchedActivitySessionId: t.id } : { matchedWorkoutId: t.id }),
});

const windowOf = (w: Pick<DeviceWorkoutRow, "startedAt" | "endedAt" | "localDate">) => ({ startedAt: w.startedAt, endedAt: w.endedAt, localDate: w.localDate });

export function workoutTypeLabel(w: Pick<DeviceWorkoutRow, "activityType" | "activityTypeRaw">): string {
  return w.activityType === "other" && w.activityTypeRaw ? `Workout (${w.activityTypeRaw})` : DEVICE_ACTIVITY_LABEL[w.activityType];
}

// ---------------------------------------------------------------------------
// What a workout could belong to
// ---------------------------------------------------------------------------

/**
 * Everything on one athlete's record between two local dates that a watch workout could be the
 * same activity as. No access check: callers have done it.
 *
 * Left out on purpose: an event day whose check says "cancelled" or "did not go"; rest and travel
 * days; a load row that already belongs to an event day (the event stands for it); a watch
 * entry's own load row; and a Teamwork load row on a day with a booking (the booking stands for it).
 */
export async function dayCandidates(tx: Tx, orgId: string, athleteId: string, from: string, to: string, tz: string): Promise<MatchCandidate[]> {
  if (to < from) return [];
  const out: MatchCandidate[] = [];
  const eventRows = await tx
    .select({ e: anywhereSeasonEvents, team: anywhereSeasons.teamName, link: anywhereCalendarLinks.label })
    .from(anywhereSeasonEvents)
    .leftJoin(anywhereSeasons, eq(anywhereSeasons.id, anywhereSeasonEvents.seasonId))
    .leftJoin(anywhereCalendarLinks, eq(anywhereCalendarLinks.id, anywhereSeasonEvents.calendarLinkId))
    .where(and(eq(anywhereSeasonEvents.orgId, orgId), eq(anywhereSeasonEvents.athleteId, athleteId), lte(anywhereSeasonEvents.startsOn, to), gte(anywhereSeasonEvents.endsOn, from)));
  const checks = await tx
    .select({ eventId: anywhereAfterChecks.eventId, date: anywhereAfterChecks.occurrenceDate, participated: anywhereAfterChecks.participated })
    .from(anywhereAfterChecks)
    .where(and(eq(anywhereAfterChecks.orgId, orgId), eq(anywhereAfterChecks.athleteId, athleteId), gte(anywhereAfterChecks.occurrenceDate, from), lte(anywhereAfterChecks.occurrenceDate, to)));
  const didNotHappen = new Set(checks.filter((c) => c.eventId && c.participated !== "yes").map((c) => `${c.eventId}:${c.date}`));
  for (const r of eventRows) {
    if (!isLoggableKind(r.e.kind)) continue;
    for (const o of eventOccurrences(r.e, from, to)) {
      if (didNotHappen.has(`${o.eventId}:${o.date}`)) continue;
      out.push({
        kind: "event",
        id: o.eventId,
        date: o.date,
        type: EVENT_KIND_LABEL[r.e.kind],
        title: eventLabel(r.e),
        from: r.team ?? r.link ?? "",
        startsAt: o.startsAt,
        endsAt: o.endsAt,
        assumedEndsAt: o.startsAt && !o.endsAt ? new Date(o.startsAt.getTime() + ASSUMED_EVENT_MINUTES * 60_000) : null,
      });
    }
  }

  const booked = await tx
    .select({ id: bookings.id, title: scheduleSessions.title, startsAt: scheduleSessions.startsAt, endsAt: scheduleSessions.endsAt })
    .from(bookings)
    .innerJoin(scheduleSessions, eq(scheduleSessions.id, bookings.sessionId))
    .where(
      and(
        eq(bookings.orgId, orgId),
        eq(scheduleSessions.orgId, orgId),
        eq(bookings.athleteId, athleteId),
        inArray(bookings.status, ["booked", "attended"]),
        ne(scheduleSessions.status, "cancelled"),
        gte(scheduleSessions.startsAt, localDayBounds(from, tz).start),
        lt(scheduleSessions.startsAt, localDayBounds(to, tz).end),
      ),
    );
  const bookingDays = new Set<string>();
  for (const b of booked) {
    const date = localYmd(b.startsAt, tz);
    bookingDays.add(date);
    out.push({ kind: "booking", id: b.id, date, type: "Teamwork session", title: b.title, from: "Teamwork", startsAt: b.startsAt, endsAt: b.endsAt });
  }

  const load = await loadEntries(tx, orgId, athleteId, from, to);
  if (load.length) {
    const acts = await tx
      .select({ id: activitySessions.id, source: activitySessions.source })
      .from(activitySessions)
      .where(and(eq(activitySessions.orgId, orgId), eq(activitySessions.athleteId, athleteId), gte(activitySessions.activityDate, from), lte(activitySessions.activityDate, to)));
    const logs = await tx
      .select({ activitySessionId: anywhereSportLogs.activitySessionId, eventId: anywhereSportLogs.eventId, kind: anywhereSportLogs.kind })
      .from(anywhereSportLogs)
      .where(and(eq(anywhereSportLogs.orgId, orgId), eq(anywhereSportLogs.athleteId, athleteId), gte(anywhereSportLogs.occurrenceDate, from), lte(anywhereSportLogs.occurrenceDate, to)));
    const actSource = new Map(acts.map((a) => [a.id, a.source]));
    const logByAct = new Map(logs.map((l) => [l.activitySessionId, l]));
    for (const row of load) {
      if (row.kind === "rest") continue;
      const log = row.source === "activity" ? logByAct.get(row.id) : undefined;
      if (row.source === "activity" && actSource.get(row.id) === DEVICE_LOAD_SOURCE) continue;
      if (log?.eventId) continue;
      if (row.origin === "gym" && bookingDays.has(row.date)) continue;
      const type =
        row.origin === "gym"
          ? "Teamwork session"
          : row.origin === "on_your_own"
            ? "On Your Own session"
            : log
              ? EVENT_KIND_LABEL[log.kind]
              : row.kind === "practice"
                ? "Practice"
                : row.kind === "game"
                  ? "Game"
                  : "Activity";
      const title = row.source === "workout" ? row.label.replace(/^Workout: /, "") : row.origin === "gym" || row.origin === "on_your_own" ? type : (row.notes ?? type);
      out.push({
        kind: row.source === "workout" ? "workout" : "activity",
        id: row.id,
        date: row.date,
        type,
        title,
        from: row.origin === "gym" || row.origin === "on_your_own" ? "Teamwork" : "",
        startsAt: null,
        endsAt: null,
        note: `${row.origin === "gym" || row.origin === "on_your_own" ? "On record" : "Entered by hand"}${row.durationMin != null ? `, ${row.durationMin} min` : ""}`,
      });
    }
  }
  return out;
}

/** What to ask a person about for one workout that stands alone (also when the rule would attach it on the next sync). */
export function offersFor(w: Pick<DeviceWorkoutRow, "startedAt" | "endedAt" | "localDate">, candidates: readonly MatchCandidate[]): MatchCandidate[] {
  const d = decideMatch(windowOf(w), candidates);
  return d.auto ? [d.auto] : d.offers;
}

// ---------------------------------------------------------------------------
// The rule, applied after a sync
// ---------------------------------------------------------------------------

export type RematchSummary = { attached: number; released: number; duplicates: number };

/**
 * Re-apply device_workout_match_v1 to one athlete's workouts between two local dates. Called
 * after every sync, inside the same transaction, with the athlete row locked.
 *
 * Left alone: anything a person decided (`person`, `detached`) while its target still exists,
 * and any workout a person has rated. A match the rule made stays while it still holds.
 */
export async function rematchWorkouts(tx: Tx, input: { orgId: string; athleteId: string; from: string; to: string; tz: string; now: Date }): Promise<RematchSummary> {
  const { orgId, athleteId, tz, now } = input;
  // One day either side, so a recording that crosses midnight still meets its duplicate.
  const from = addDaysYmd(input.from, -1);
  const to = addDaysYmd(input.to, 1);
  const rows = await tx
    .select()
    .from(deviceWorkouts)
    .where(and(eq(deviceWorkouts.orgId, orgId), eq(deviceWorkouts.athleteId, athleteId), gte(deviceWorkouts.localDate, from), lte(deviceWorkouts.localDate, to)))
    .orderBy(asc(deviceWorkouts.createdAt), asc(deviceWorkouts.id));
  const summary: RematchSummary = { attached: 0, released: 0, duplicates: 0 };
  if (!rows.length) return summary;
  const candidates = await dayCandidates(tx, orgId, athleteId, from, to, tz);
  const has = (t: MatchTarget) => candidates.some((c) => c.kind === t.kind && c.id === t.id && c.date === t.date);
  const save = async (w: DeviceWorkoutRow, patch: Partial<DeviceWorkoutRow>) => {
    Object.assign(w, patch);
    await tx.update(deviceWorkouts).set({ ...patch, updatedAt: now }).where(eq(deviceWorkouts.id, w.id));
  };
  const alone = { ...NO_TARGET, matchState: "unmatched" as DeviceMatchState, matchDecidedBy: null, matchDecidedAt: null };

  const primaries: DeviceWorkoutRow[] = [];
  for (const w of rows) {
    // 1. A match whose target is gone (deleted, moved to another day, or answered "did not go") stands alone again.
    const t = targetOf(w);
    if ((w.matchState === "auto" || w.matchState === "person") && (!t || (t.kind === "event" && !has(t)))) {
      await save(w, alone);
      summary.released++;
    }

    // 2. Two recordings of the same stretch of time are one workout. The first one received stays.
    const decidedByPerson = w.matchState === "person" || w.matchState === "detached" || !!w.activitySessionId;
    const first = primaries.find((p) => isDuplicateRecording(w, p));
    if (first && !decidedByPerson) {
      if (w.duplicateOfId !== first.id || w.matchState !== "unmatched") {
        await save(w, { ...alone, duplicateOfId: first.id });
        summary.duplicates++;
      }
      continue;
    }
    if (w.duplicateOfId) await save(w, { duplicateOfId: null });
    primaries.push(w);

    // 3. The rule. Never for something a person decided or rated.
    if (decidedByPerson) continue;
    const current = targetOf(w);
    if (w.matchState === "auto" && current && autoMatchStillHolds(windowOf(w), current, candidates)) continue;
    const decision = decideMatch(windowOf(w), candidates);
    if (decision.auto) {
      const next: MatchTarget = { kind: decision.auto.kind, id: decision.auto.id, date: decision.auto.date };
      if (!current || candidateKey(current) !== candidateKey(next)) {
        await save(w, { ...targetColumns(next), matchState: "auto", matchDecidedBy: null, matchDecidedAt: null });
        summary.attached++;
      }
    } else if (w.matchState === "auto") {
      await save(w, alone);
      summary.released++;
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// What a person can do with a watch entry
// ---------------------------------------------------------------------------

async function workoutForDecision(tx: Tx, v: Viewer, workoutId: string, now: Date) {
  if (!z.string().uuid().safeParse(workoutId).success) throw new AuthzError("Workout not found.");
  const [found] = await tx.select({ athleteId: deviceWorkouts.athleteId }).from(deviceWorkouts).where(and(eq(deviceWorkouts.id, workoutId), eq(deviceWorkouts.orgId, v.orgId)));
  if (!found) throw new AuthzError("Workout not found.");
  const { tz } = await orgDeviceSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const access = await anywhereAccess(tx, v, found.athleteId, today);
  if (!access?.canSeeTraining) throw new AuthzError();
  // The same people who may answer how hard a practice felt: the athlete, a coach or staff member
  // who may log training for them, and a guardian of an athlete under 13 (training.log_at_home).
  const sections = await afterCheckSections(tx, v, found.athleteId, today);
  if (!sections.effort) throw new AuthzError();
  const [a] = await tx.select({ isDemo: athletes.isDemo }).from(athletes).where(and(eq(athletes.id, found.athleteId), eq(athletes.orgId, v.orgId))).for("update");
  // Read again under the athlete lock, so a sync running at the same moment cannot interleave.
  const [w] = await tx.select().from(deviceWorkouts).where(and(eq(deviceWorkouts.id, workoutId), eq(deviceWorkouts.orgId, v.orgId)));
  if (!w) throw new AuthzError("Workout not found.");
  if (w.duplicateOfId) throw new UserError("This is a second recording of a workout that is already on the record.");
  if (w.localDate < addDaysYmd(today, -DEVICE_DECISION_MAX_DAYS_BACK)) throw new UserError(`Watch entries can be changed for up to ${DEVICE_DECISION_MAX_DAYS_BACK} days back.`);
  return { w, tz, today, access, sections, isDemo: a?.isDemo ?? false };
}

const describe = (w: DeviceWorkoutRow) => `${workoutTypeLabel(w)}, ${workoutMinutes(w.durationSeconds)} min on ${w.localDate}`;
const describeTarget = (c: MatchCandidate) => `${c.type}${c.title && c.title !== c.type ? ` (${c.title})` : ""} on ${c.date}`;

export const attachInput = z.object({
  workoutId: z.string().uuid(),
  kind: z.enum(["event", "booking", "activity", "workout"]),
  targetId: z.string().uuid(),
});

/**
 * A person says "yes, this was that practice" (or session, or the line they typed). The workout
 * is attached and stays attached whatever a later sync finds. If the workout had been rated, its
 * own load row is folded in so the activity is still counted once: it becomes the event day's
 * load row when the event had none, and is removed when the target already carries its own.
 */
export async function attachWorkout(tx: Tx, v: Viewer, raw: unknown, now = new Date()): Promise<{ athleteId: string; target: MatchCandidate; ownLoad: "none" | "moved_to_event" | "removed" }> {
  const input = attachInput.parse(raw);
  const { w, tz } = await workoutForDecision(tx, v, input.workoutId, now);
  const candidates = await dayCandidates(tx, v.orgId, w.athleteId, w.localDate, w.localDate, tz);
  const target = candidates.find((c) => c.kind === input.kind && c.id === input.targetId && c.date === w.localDate);
  if (!target) throw new UserError("That is not on the record for the same day as this workout.");
  let ownLoad: "none" | "moved_to_event" | "removed" = "none";
  if (w.activitySessionId) {
    const ownRow = w.activitySessionId;
    let moved = false;
    if (target.kind === "event") {
      const [log] = await tx.select({ id: anywhereSportLogs.id }).from(anywhereSportLogs).where(and(eq(anywhereSportLogs.orgId, v.orgId), eq(anywhereSportLogs.eventId, target.id), eq(anywhereSportLogs.occurrenceDate, target.date)));
      const [e] = await tx.select().from(anywhereSeasonEvents).where(and(eq(anywhereSeasonEvents.id, target.id), eq(anywhereSeasonEvents.orgId, v.orgId)));
      if (!log && e) {
        // The event day has no load row yet: the watch entry's row becomes it (same minutes, same effort), filed like any event log.
        const { sportLogKind, activityKind } = loadKindsFor(e.kind);
        await tx.update(deviceWorkouts).set({ activitySessionId: null }).where(eq(deviceWorkouts.id, w.id));
        await tx.update(activitySessions).set({ source: "sport", kind: activityKind, activityDate: target.date, notes: `Sport: ${eventLabel(e)}`.slice(0, 300) }).where(and(eq(activitySessions.id, ownRow), eq(activitySessions.orgId, v.orgId)));
        await tx.insert(anywhereSportLogs).values({ orgId: v.orgId, athleteId: w.athleteId, eventId: e.id, occurrenceDate: target.date, kind: sportLogKind, clientKey: `event:${e.id}:${target.date}`, activitySessionId: ownRow, loggedBy: w.ratedBy ?? v.userId, isDemo: w.isDemo });
        moved = true;
        ownLoad = "moved_to_event";
      }
    }
    if (!moved) {
      await tx.update(deviceWorkouts).set({ activitySessionId: null }).where(eq(deviceWorkouts.id, w.id));
      await tx.delete(activitySessions).where(and(eq(activitySessions.id, ownRow), eq(activitySessions.orgId, v.orgId)));
      ownLoad = "removed";
    }
  }
  await tx
    .update(deviceWorkouts)
    .set({ ...targetColumns({ kind: target.kind, id: target.id, date: target.date }), matchState: "person", matchDecidedBy: v.userId, matchDecidedAt: now, activitySessionId: null, updatedAt: now })
    .where(eq(deviceWorkouts.id, w.id));
  await audit(tx, actorOf(v), "anywhere.device.workout_attach", "device_workout", w.id, {
    summary: `Attached watch entry (${describe(w)}) to ${describeTarget(target)}.${ownLoad === "moved_to_event" ? " Its minutes and effort became that event's load row." : ownLoad === "removed" ? " Its own load row was removed so the activity is counted once." : ""}`,
  });
  return { athleteId: w.athleteId, target, ownLoad };
}

/**
 * A person says "no, this was something else". The workout stands alone from now on and a later
 * sync never attaches it again. Nothing typed on the item it was attached to changes.
 */
export async function detachWorkout(tx: Tx, v: Viewer, workoutId: string, now = new Date()): Promise<{ athleteId: string }> {
  const { w } = await workoutForDecision(tx, v, workoutId, now);
  const was = w.matchState;
  await tx.update(deviceWorkouts).set({ ...NO_TARGET, matchState: "detached", matchDecidedBy: v.userId, matchDecidedAt: now, updatedAt: now }).where(eq(deviceWorkouts.id, w.id));
  await audit(tx, actorOf(v), "anywhere.device.workout_detach", "device_workout", w.id, {
    summary: `Marked watch entry (${describe(w)}) as its own activity${was === "auto" || was === "person" ? " and removed it from what it was attached to" : ""}.`,
  });
  return { athleteId: w.athleteId };
}

/**
 * Undo a person's "something else" or "yes, this was it": the workout goes back to the rule,
 * which may attach it again right away. A rated workout keeps its rating and is not attached by the rule.
 */
export async function resetWorkoutMatch(tx: Tx, v: Viewer, workoutId: string, now = new Date()): Promise<{ athleteId: string }> {
  const { w, tz } = await workoutForDecision(tx, v, workoutId, now);
  if (w.matchState !== "person" && w.matchState !== "detached") return { athleteId: w.athleteId };
  await tx.update(deviceWorkouts).set({ ...NO_TARGET, matchState: "unmatched", matchDecidedBy: null, matchDecidedAt: null, updatedAt: now }).where(eq(deviceWorkouts.id, w.id));
  await rematchWorkouts(tx, { orgId: v.orgId, athleteId: w.athleteId, from: w.localDate, to: w.localDate, tz, now });
  await audit(tx, actorOf(v), "anywhere.device.workout_reset", "device_workout", w.id, { summary: `Cleared the answer on watch entry (${describe(w)}); the matching rule decides again.` });
  return { athleteId: w.athleteId };
}

export const rateInput = z.object({
  workoutId: z.string().uuid(),
  rpe: z.coerce.number({ message: "Choose how hard it felt" }).int("Choose how hard it felt").min(0, "Choose 0 to 10").max(10, "Choose 0 to 10"),
});

/**
 * One question for a workout that stands alone: how hard did it feel (0 to 10)? The answer writes
 * ONE load row: minutes from the watch, effort from the person, source "device". Answering again
 * changes that same row. Until someone answers, the workout's load is not known, never zero.
 *
 * Refused while the workout could still be something already on the record: the person answers
 * "Was this your practice?" first, so a practice is never rated once here and once in its check.
 */
export async function rateWorkout(tx: Tx, v: Viewer, raw: unknown, now = new Date()): Promise<{ athleteId: string; activitySessionId: string; load: number; status: "created" | "updated" }> {
  const input = rateInput.parse(raw);
  const { w, tz, sections, isDemo } = await workoutForDecision(tx, v, input.workoutId, now);
  if (w.matchState === "auto" || w.matchState === "person") throw new UserError("This workout is attached to something already on the record. Its effort belongs there.");
  if (w.matchState === "unmatched") {
    const offers = offersFor(w, await dayCandidates(tx, v.orgId, w.athleteId, w.localDate, w.localDate, tz));
    if (offers.length) throw new UserError("First say whether this was one of the things already on the record that day.");
  }
  const minutes = workoutMinutes(w.durationSeconds);
  const load = minutes * input.rpe;
  if (w.activitySessionId) {
    await tx.update(activitySessions).set({ sessionRpe: input.rpe, durationMinutes: minutes, activityDate: w.localDate }).where(and(eq(activitySessions.id, w.activitySessionId), eq(activitySessions.orgId, v.orgId)));
    await tx.update(deviceWorkouts).set({ ratedBy: v.userId, ratedAs: sections.as, ratedAt: now, updatedAt: now }).where(eq(deviceWorkouts.id, w.id));
    await audit(tx, actorOf(v), "anywhere.device.workout_rate_update", "activity_session", w.activitySessionId, { summary: `Changed the effort on watch entry (${describe(w)}): ${minutes} min at RPE ${input.rpe} = ${load} AU` });
    return { athleteId: w.athleteId, activitySessionId: w.activitySessionId, load, status: "updated" };
  }
  const [act] = await tx
    .insert(activitySessions)
    .values({ orgId: v.orgId, athleteId: w.athleteId, activityDate: w.localDate, kind: "other", durationMinutes: minutes, sessionRpe: input.rpe, notes: `Watch: ${workoutTypeLabel(w)}`.slice(0, 300), enteredBy: v.userId, source: DEVICE_LOAD_SOURCE, isDemo })
    .returning({ id: activitySessions.id });
  await tx.update(deviceWorkouts).set({ activitySessionId: act.id, ratedBy: v.userId, ratedAs: sections.as, ratedAt: now, updatedAt: now }).where(eq(deviceWorkouts.id, w.id));
  await audit(tx, actorOf(v), "anywhere.device.workout_rate", "activity_session", act.id, {
    summary: `Rated watch entry (${describe(w)}): ${minutes} min from the watch at RPE ${input.rpe} = ${load} AU (source device)${sections.as === "guardian" ? " (answered by a parent)" : sections.as === "staff" ? " (entered by staff)" : ""}`,
  });
  return { athleteId: w.athleteId, activitySessionId: act.id, load, status: "created" };
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/** What the activity record needs from one workout. No heart rate, no calories. */
export type DeviceRecordRow = {
  id: string;
  date: string;
  startedAt: Date;
  endedAt: Date;
  minutes: number;
  typeLabel: string;
  providerLabel: string;
  /** What it is attached to, or null when it stands alone. */
  target: MatchTarget | null;
  /** The load row written when a person rated it. */
  ownLoadId: string | null;
  /** Standing alone while something on that day could be the same activity: a person is asked. */
  asking: boolean;
};

/** One athlete's watch workouts between two local dates, for the activity record. No access check: callers have done it. */
export async function deviceRecordRows(tx: Tx, orgId: string, athleteId: string, from: string, to: string, tz: string): Promise<DeviceRecordRow[]> {
  const rows = await tx
    .select()
    .from(deviceWorkouts)
    .where(and(eq(deviceWorkouts.orgId, orgId), eq(deviceWorkouts.athleteId, athleteId), gte(deviceWorkouts.localDate, from), lte(deviceWorkouts.localDate, to), isNull(deviceWorkouts.duplicateOfId)))
    .orderBy(asc(deviceWorkouts.startedAt));
  if (!rows.length) return [];
  const needAsk = rows.some((w) => w.matchState === "unmatched");
  const candidates = needAsk ? await dayCandidates(tx, orgId, athleteId, from, to, tz) : [];
  return rows.map((w) => ({
    id: w.id,
    date: w.localDate,
    startedAt: w.startedAt,
    endedAt: w.endedAt,
    minutes: workoutMinutes(w.durationSeconds),
    typeLabel: workoutTypeLabel(w),
    providerLabel: DEVICE_PROVIDER_LABEL[w.provider],
    target: targetOf(w),
    ownLoadId: w.activitySessionId,
    asking: w.matchState === "unmatched" && offersFor(w, candidates).length > 0,
  }));
}

export type WatchWorkoutView = {
  id: string;
  athleteId: string;
  date: string;
  startedAt: Date;
  endedAt: Date;
  minutes: number;
  activityType: DeviceActivityType;
  typeLabel: string;
  distanceMeters: number | null;
  provider: DeviceProvider;
  providerLabel: string;
  /** The watch or app that recorded it, as the phone named it. */
  sourceName: string | null;
  receivedAt: Date;
  isDemo: boolean;
  matchState: DeviceMatchState;
  /** "attached" = beside something on the record. "asking" = stands alone and a person is asked. "own" = stands alone. */
  standing: "attached" | "asking" | "own";
  attachedTo: { kind: MatchTargetKind; id: string; date: string; label: string; byPerson: boolean } | null;
  /** For "asking": what it could be. */
  offers: MatchCandidate[];
  /** Everything else on that day it could be attached to by hand. */
  sameDay: MatchCandidate[];
  /** Effort a person gave it (stands alone only). null = not answered. */
  effort: number | null;
  /** minutes x effort. null = not known. */
  load: number | null;
  /** undefined = this viewer may not see heart rate and calories. null inside = the watch did not send it. */
  health: { avgHeartRate: number | null; maxHeartRate: number | null; activeEnergyKcal: number | null } | undefined;
  /** "7:10 AM to 7:42 AM" in the facility's timezone. */
  timeText: string;
};

function toView(w: DeviceWorkoutRow, ctx: { candidates: readonly MatchCandidate[]; rpe: Map<string, number | null>; canSeeHealth: boolean; tz: string }): WatchWorkoutView {
  const target = targetOf(w);
  const sameDay = ctx.candidates.filter((c) => c.date === w.localDate);
  const found = target ? sameDay.find((c) => c.kind === target.kind && c.id === target.id) : undefined;
  const offers = w.matchState === "unmatched" ? offersFor(w, ctx.candidates) : [];
  const minutes = workoutMinutes(w.durationSeconds);
  const effort = w.activitySessionId ? (ctx.rpe.get(w.activitySessionId) ?? null) : null;
  const fallback = target?.kind === "event" ? "an event on the calendar" : target?.kind === "booking" ? "a Teamwork session" : "a line on the record";
  return {
    id: w.id,
    athleteId: w.athleteId,
    date: w.localDate,
    startedAt: w.startedAt,
    endedAt: w.endedAt,
    minutes,
    activityType: w.activityType,
    typeLabel: workoutTypeLabel(w),
    distanceMeters: w.distanceMeters,
    provider: w.provider,
    providerLabel: DEVICE_PROVIDER_LABEL[w.provider],
    sourceName: w.sourceName,
    receivedAt: w.receivedAt,
    isDemo: w.isDemo,
    matchState: w.matchState,
    standing: target ? "attached" : offers.length ? "asking" : "own",
    attachedTo: target ? { ...target, label: found ? `${found.type}${found.title && found.title !== found.type ? `: ${found.title}` : ""}` : fallback, byPerson: w.matchState === "person" } : null,
    offers,
    sameDay: sameDay.filter((c) => !target || !(c.kind === target.kind && c.id === target.id)),
    effort,
    load: target ? null : srpeLoad(w.activitySessionId ? minutes : null, effort),
    health: ctx.canSeeHealth ? { avgHeartRate: w.avgHeartRate, maxHeartRate: w.maxHeartRate, activeEnergyKcal: w.activeEnergyKcal } : undefined,
    timeText: `${fmtTime(w.startedAt, ctx.tz)} to ${fmtTime(w.endedAt, ctx.tz)}`,
  };
}

async function ownEfforts(tx: Tx, orgId: string, rows: readonly DeviceWorkoutRow[]): Promise<Map<string, number | null>> {
  const ids = rows.map((r) => r.activitySessionId).filter((x): x is string => !!x);
  if (!ids.length) return new Map();
  const acts = await tx.select({ id: activitySessions.id, rpe: activitySessions.sessionRpe }).from(activitySessions).where(and(eq(activitySessions.orgId, orgId), inArray(activitySessions.id, ids)));
  return new Map(acts.map((a) => [a.id, a.rpe]));
}

export type WatchWorkouts = {
  athleteId: string;
  firstName: string;
  tz: string;
  today: string;
  canSeeHealth: boolean;
  /** May this viewer attach, detach and rate (the same people who may answer how hard a practice felt)? */
  canDecide: boolean;
  /** How far back a decision can still be made. */
  decideFrom: string;
  workouts: WatchWorkoutView[];
};

/** One athlete's watch workouts between two local dates, newest first. Needs training.read. */
export async function athleteWatchWorkouts(tx: Tx, v: Viewer, athleteId: string, range: { from: string; to: string }, now = new Date()): Promise<WatchWorkouts> {
  await requireOnAthlete(tx, v, athleteId, "training.read");
  const { tz } = await orgDeviceSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const access = await anywhereAccess(tx, v, athleteId, today);
  if (!access?.canSeeTraining) throw new AuthzError();
  const sections = await afterCheckSections(tx, v, athleteId, today);
  const rows = await tx
    .select()
    .from(deviceWorkouts)
    .where(and(eq(deviceWorkouts.orgId, v.orgId), eq(deviceWorkouts.athleteId, athleteId), gte(deviceWorkouts.localDate, range.from), lte(deviceWorkouts.localDate, range.to), isNull(deviceWorkouts.duplicateOfId)))
    .orderBy(desc(deviceWorkouts.startedAt));
  const candidates = rows.length ? await dayCandidates(tx, v.orgId, athleteId, range.from, range.to, tz) : [];
  const rpe = await ownEfforts(tx, v.orgId, rows);
  const canSeeHealth = access.caps.has("health.read");
  return {
    athleteId,
    firstName: access.firstName,
    tz,
    today,
    canSeeHealth,
    canDecide: sections.effort,
    decideFrom: addDaysYmd(today, -DEVICE_DECISION_MAX_DAYS_BACK),
    workouts: rows.map((w) => toView(w, { candidates, rpe, canSeeHealth, tz })),
  };
}

export type WatchWorkoutDetail = { workout: WatchWorkoutView; firstName: string; tz: string; canDecide: boolean; canSeeHealth: boolean };

/** One watch workout, filtered to what this viewer may see. Needs training.read on its athlete. */
export async function watchWorkoutDetail(tx: Tx, v: Viewer, workoutId: string, now = new Date()): Promise<WatchWorkoutDetail> {
  if (!z.string().uuid().safeParse(workoutId).success) throw new AuthzError("Workout not found.");
  const [w] = await tx.select().from(deviceWorkouts).where(and(eq(deviceWorkouts.id, workoutId), eq(deviceWorkouts.orgId, v.orgId)));
  if (!w) throw new AuthzError("Workout not found.");
  await requireOnAthlete(tx, v, w.athleteId, "training.read");
  const { tz } = await orgDeviceSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const access = await anywhereAccess(tx, v, w.athleteId, today);
  if (!access?.canSeeTraining) throw new AuthzError();
  const sections = await afterCheckSections(tx, v, w.athleteId, today);
  const candidates = await dayCandidates(tx, v.orgId, w.athleteId, w.localDate, w.localDate, tz);
  const canSeeHealth = access.caps.has("health.read");
  const inWindow = w.localDate >= addDaysYmd(today, -DEVICE_DECISION_MAX_DAYS_BACK);
  return {
    workout: toView(w, { candidates, rpe: await ownEfforts(tx, v.orgId, [w]), canSeeHealth, tz }),
    firstName: access.firstName,
    tz,
    canDecide: sections.effort && inWindow && !w.duplicateOfId,
    canSeeHealth,
  };
}
