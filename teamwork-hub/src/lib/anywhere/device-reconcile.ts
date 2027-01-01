import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import type { Tx } from "@/db";
import { activitySessions, deviceWorkouts } from "@/db/schema";
import { audit, type AuditActor } from "@/lib/audit";
import { overlapsSubstantially } from "./device-match";

/**
 * Two small hooks the after-activity check and the practice log call, so that a watch entry and
 * the event it belongs to never both carry a load row. Kept in its own file (no import of
 * season.ts or after-check.ts) so those two can call it without an import cycle.
 */

/** The four "attached to" columns, cleared together. */
export const NO_TARGET = { matchedEventId: null, matchedEventDate: null, matchedBookingId: null, matchedActivitySessionId: null, matchedWorkoutId: null } as const;

/**
 * An event day has just been given its load row (someone answered the check or logged the
 * practice). A watch entry that stands alone, was already rated, and covers substantially the
 * same time as that event is the same activity: it is attached to the event day and its own load
 * row is removed, so the activity is counted once, with the minutes and effort the person just
 * typed for the event. Entries a person marked as "something else" are left alone.
 */
export async function absorbRatedWorkoutsIntoEventDay(
  tx: Tx,
  actor: AuditActor,
  input: { orgId: string; athleteId: string; eventId: string; date: string; startsAt: Date | null; endsAt: Date | null; now?: Date },
): Promise<number> {
  if (!input.startsAt || !input.endsAt || input.endsAt <= input.startsAt) return 0;
  const rows = await tx
    .select()
    .from(deviceWorkouts)
    .where(and(eq(deviceWorkouts.orgId, input.orgId), eq(deviceWorkouts.athleteId, input.athleteId), eq(deviceWorkouts.localDate, input.date), eq(deviceWorkouts.matchState, "unmatched"), isNotNull(deviceWorkouts.activitySessionId), isNull(deviceWorkouts.duplicateOfId)));
  let n = 0;
  for (const w of rows) {
    if (!overlapsSubstantially({ startedAt: w.startedAt, endedAt: w.endedAt }, { startedAt: input.startsAt, endedAt: input.endsAt })) continue;
    const ownRow = w.activitySessionId!;
    await tx.update(deviceWorkouts).set({ ...NO_TARGET, matchState: "auto", matchedEventId: input.eventId, matchedEventDate: input.date, activitySessionId: null, updatedAt: input.now ?? new Date() }).where(eq(deviceWorkouts.id, w.id));
    await tx.delete(activitySessions).where(and(eq(activitySessions.id, ownRow), eq(activitySessions.orgId, input.orgId)));
    await audit(tx, actor, "anywhere.device.workout_absorbed", "device_workout", w.id, {
      summary: `A watch entry on ${input.date} covers the same time as the event that was just answered. It was attached to that event and its own load row was removed, so the activity is counted once.`,
    });
    n++;
  }
  return n;
}

/**
 * The check for an event day now says "cancelled" or "did not go". Whatever the watch recorded
 * at that time was something else: entries attached to that event day go back to standing alone.
 */
export async function releaseWorkoutsFromEventDay(tx: Tx, input: { orgId: string; eventId: string; date: string; now?: Date }): Promise<number> {
  const done = await tx
    .update(deviceWorkouts)
    .set({ ...NO_TARGET, matchState: "unmatched", matchDecidedBy: null, matchDecidedAt: null, updatedAt: input.now ?? new Date() })
    .where(and(eq(deviceWorkouts.orgId, input.orgId), eq(deviceWorkouts.matchedEventId, input.eventId), eq(deviceWorkouts.matchedEventDate, input.date), or(eq(deviceWorkouts.matchState, "auto"), eq(deviceWorkouts.matchState, "person"))))
    .returning({ id: deviceWorkouts.id });
  return done.length;
}
