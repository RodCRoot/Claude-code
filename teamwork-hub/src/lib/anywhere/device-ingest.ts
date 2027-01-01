import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import { activitySessions, athletes, deviceConnections, deviceWorkouts } from "@/db/schema";
import { audit } from "@/lib/audit";
import { addDaysYmd, localYmd } from "@/lib/time";
import {
  ACTIVE_ENERGY_MAX_KCAL,
  DEVICE_DECISION_MAX_DAYS_BACK,
  DEVICE_PROVIDER_LABEL,
  DISTANCE_MAX_METERS,
  DURATION_SLACK_SECONDS,
  HEART_RATE_MAX,
  HEART_RATE_MIN,
  INGEST_FUTURE_TOLERANCE_MINUTES,
  INGEST_MAX_AGE_DAYS,
  INGEST_MAX_ITEMS,
  WORKOUT_MAX_SECONDS,
  mapActivityType,
  orgDeviceSettings,
  workoutMinutes,
} from "./device-common";
import { rematchWorkouts, type RematchSummary } from "./device-workouts";
import type { DeviceConnection } from "./devices";

/**
 * Receiving workouts from the phone app.
 *
 * One request carries up to 100 workout summaries and up to 100 ids of workouts the person
 * deleted on the phone. Each item is checked on its own and gets its own result, so one bad item
 * never loses the rest. The same workout sent twice changes nothing; a workout that changed on
 * the phone is updated in place. Identity is (athlete, provider, externalId).
 *
 * Only the fields named below are read. Anything else in an item (a heart rate series, a route,
 * sleep) is ignored and never stored. A missing value is stored as NULL; a zero for heart rate,
 * calories or distance is refused, so a zero can never stand in for "not known".
 *
 * Nothing in this file logs a request body, a token or a workout.
 */

export const ITEM_ERRORS = [
  "invalid_item",
  "invalid_external_id",
  "invalid_activity_type",
  "invalid_time",
  "end_before_start",
  "too_long",
  "invalid_duration",
  "invalid_heart_rate",
  "invalid_active_energy",
  "invalid_distance",
  "invalid_source_name",
  "in_future",
  "too_old",
] as const;
export type ItemError = (typeof ITEM_ERRORS)[number];

export const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** ISO 8601 with a time and an offset ("Z" or "+05:00"). A time with no offset is refused: the Hub would have to guess. */
const ISO_INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

const instant = z
  .string({ message: "invalid_time" })
  .max(40, "invalid_time")
  .transform((s, ctx) => {
    const m = ISO_INSTANT.exec(s);
    const t = m ? Date.parse(`${m[1]}${(m[2] ?? "").slice(0, 4)}${m[3]}`) : NaN;
    if (Number.isNaN(t)) {
      ctx.addIssue({ code: "custom", message: "invalid_time" });
      return z.NEVER;
    }
    return new Date(t);
  });

/** An optional measurement: absent or null stays null; a number is rounded and must be inside the range. Zero is outside every range. */
const measure = (min: number, max: number, code: ItemError) =>
  z
    .number({ message: code })
    .transform((n) => Math.round(n))
    .refine((n) => Number.isFinite(n) && n >= min && n <= max, code)
    .nullish()
    .transform((n) => n ?? null);

export const workoutItem = z
  .object({
    externalId: z.string({ message: "invalid_external_id" }).regex(EXTERNAL_ID_PATTERN, "invalid_external_id"),
    activityType: z.string({ message: "invalid_activity_type" }).trim().min(1, "invalid_activity_type").max(60, "invalid_activity_type"),
    startedAt: instant,
    endedAt: instant,
    durationSeconds: z
      .number({ message: "invalid_duration" })
      .transform((n) => Math.round(n))
      .refine((n) => Number.isFinite(n) && n >= 1 && n <= WORKOUT_MAX_SECONDS, "invalid_duration"),
    avgHeartRate: measure(HEART_RATE_MIN, HEART_RATE_MAX, "invalid_heart_rate"),
    maxHeartRate: measure(HEART_RATE_MIN, HEART_RATE_MAX, "invalid_heart_rate"),
    activeEnergyKcal: measure(1, ACTIVE_ENERGY_MAX_KCAL, "invalid_active_energy"),
    distanceMeters: measure(1, DISTANCE_MAX_METERS, "invalid_distance"),
    sourceName: z
      .string({ message: "invalid_source_name" })
      .transform((s) => s.replace(/[\u0000-\u001f\u007f]/g, " ").trim())
      .refine((s) => s.length <= 80, "invalid_source_name")
      .nullish()
      .transform((s) => s || null),
  })
  .superRefine((x, ctx) => {
    const elapsed = (x.endedAt.getTime() - x.startedAt.getTime()) / 1000;
    if (elapsed <= 0) ctx.addIssue({ code: "custom", message: "end_before_start" });
    else if (elapsed > WORKOUT_MAX_SECONDS) ctx.addIssue({ code: "custom", message: "too_long" });
    else if (x.durationSeconds > elapsed + DURATION_SLACK_SECONDS) ctx.addIssue({ code: "custom", message: "invalid_duration" });
    else if (x.avgHeartRate != null && x.maxHeartRate != null && x.avgHeartRate > x.maxHeartRate) ctx.addIssue({ code: "custom", message: "invalid_heart_rate" });
  });

export type WorkoutItem = z.infer<typeof workoutItem>;

/** Check one item. Pure. `now` decides "in the future" and "too old". */
export function checkWorkoutItem(raw: unknown, now: Date): { ok: true; value: WorkoutItem } | { ok: false; error: ItemError; externalId: string | null } {
  const sent = (raw as { externalId?: unknown } | null)?.externalId;
  const externalId = typeof sent === "string" && EXTERNAL_ID_PATTERN.test(sent) ? sent : null;
  const parsed = workoutItem.safeParse(raw);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? "";
    return { ok: false, error: (ITEM_ERRORS as readonly string[]).includes(message) ? (message as ItemError) : "invalid_item", externalId };
  }
  const x = parsed.data;
  const latest = now.getTime() + INGEST_FUTURE_TOLERANCE_MINUTES * 60_000;
  if (x.startedAt.getTime() > latest || x.endedAt.getTime() > latest) return { ok: false, error: "in_future", externalId };
  if (x.startedAt.getTime() < now.getTime() - INGEST_MAX_AGE_DAYS * 86_400_000) return { ok: false, error: "too_old", externalId };
  return { ok: true, value: x };
}

export type IngestItemResult = { index: number; externalId: string | null; status: "created" | "updated" | "unchanged" | "rejected"; error?: ItemError };
export type IngestDeleteResult = { index: number; externalId: string | null; status: "deleted" | "not_found" | "rejected"; error?: "invalid_external_id" };

export type IngestOutcome =
  | { ok: true; results: IngestItemResult[]; deleted: IngestDeleteResult[]; counts: { created: number; updated: number; unchanged: number; rejected: number; deleted: number }; match: RematchSummary; serverTime: Date }
  | { ok: false; error: "sync_paused" | "invalid_request" | "too_many_items" };

const sameInstant = (a: Date, b: Date) => a.getTime() === b.getTime();

/**
 * Apply one batch for the athlete behind a connection. Runs in one transaction with the athlete
 * row locked, so two phones (or a retry racing the first attempt) cannot create the same workout
 * twice or match around each other.
 */
export async function ingestWorkouts(tx: Tx, conn: DeviceConnection, body: unknown, now = new Date()): Promise<IngestOutcome> {
  const { settings, tz } = await orgDeviceSettings(tx, conn.orgId);
  if (!settings.familiesMayConnect) return { ok: false, error: "sync_paused" };
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "invalid_request" };
  const b = body as { workouts?: unknown; deleted?: unknown };
  if ((b.workouts !== undefined && !Array.isArray(b.workouts)) || (b.deleted !== undefined && !Array.isArray(b.deleted)) || (b.workouts === undefined && b.deleted === undefined)) return { ok: false, error: "invalid_request" };
  const items = (b.workouts ?? []) as unknown[];
  const removals = (b.deleted ?? []) as unknown[];
  if (items.length > INGEST_MAX_ITEMS || removals.length > INGEST_MAX_ITEMS) return { ok: false, error: "too_many_items" };

  const [athlete] = await tx.select({ id: athletes.id, isDemo: athletes.isDemo }).from(athletes).where(and(eq(athletes.id, conn.athleteId), eq(athletes.orgId, conn.orgId))).for("update");
  if (!athlete) return { ok: false, error: "invalid_request" };
  const today = localYmd(now, tz);
  const scope = and(eq(deviceWorkouts.orgId, conn.orgId), eq(deviceWorkouts.athleteId, conn.athleteId), eq(deviceWorkouts.provider, conn.provider));
  const results: IngestItemResult[] = [];
  const touched = new Set<string>();
  const counts = { created: 0, updated: 0, unchanged: 0, rejected: 0, deleted: 0 };

  for (let i = 0; i < items.length; i++) {
    const checked = checkWorkoutItem(items[i], now);
    if (!checked.ok) {
      results.push({ index: i, externalId: checked.externalId, status: "rejected", error: checked.error });
      counts.rejected++;
      continue;
    }
    const x = checked.value;
    const { type, raw } = mapActivityType(x.activityType);
    const localDate = localYmd(x.startedAt, tz);
    const facts = {
      activityType: type,
      activityTypeRaw: raw,
      startedAt: x.startedAt,
      endedAt: x.endedAt,
      localDate,
      durationSeconds: x.durationSeconds,
      avgHeartRate: x.avgHeartRate,
      maxHeartRate: x.maxHeartRate,
      activeEnergyKcal: x.activeEnergyKcal,
      distanceMeters: x.distanceMeters,
      sourceName: x.sourceName,
    };
    // Looked up one at a time on purpose: the same id twice in one batch must meet the row the first one made.
    const [existing] = await tx.select().from(deviceWorkouts).where(and(scope, eq(deviceWorkouts.externalId, x.externalId)));
    if (!existing) {
      // Spread by a millisecond per item so "first received" is the batch order.
      await tx.insert(deviceWorkouts).values({ orgId: conn.orgId, athleteId: conn.athleteId, connectionId: conn.id, provider: conn.provider, externalId: x.externalId, ...facts, receivedAt: now, isDemo: athlete.isDemo, createdAt: new Date(now.getTime() + i), updatedAt: now });
      results.push({ index: i, externalId: x.externalId, status: "created" });
      counts.created++;
      touched.add(localDate);
      continue;
    }
    const same =
      existing.activityType === facts.activityType &&
      existing.activityTypeRaw === facts.activityTypeRaw &&
      sameInstant(existing.startedAt, facts.startedAt) &&
      sameInstant(existing.endedAt, facts.endedAt) &&
      existing.durationSeconds === facts.durationSeconds &&
      existing.avgHeartRate === facts.avgHeartRate &&
      existing.maxHeartRate === facts.maxHeartRate &&
      existing.activeEnergyKcal === facts.activeEnergyKcal &&
      existing.distanceMeters === facts.distanceMeters &&
      existing.sourceName === facts.sourceName;
    if (same) {
      results.push({ index: i, externalId: x.externalId, status: "unchanged" });
      counts.unchanged++;
      continue;
    }
    await tx.update(deviceWorkouts).set({ ...facts, connectionId: conn.id, updatedAt: now }).where(eq(deviceWorkouts.id, existing.id));
    // A workout a person rated keeps its effort; the minutes on its load row are the watch's and follow the watch.
    if (existing.activitySessionId) {
      await tx.update(activitySessions).set({ durationMinutes: workoutMinutes(facts.durationSeconds), activityDate: localDate }).where(and(eq(activitySessions.id, existing.activitySessionId), eq(activitySessions.orgId, conn.orgId)));
    }
    results.push({ index: i, externalId: x.externalId, status: "updated" });
    counts.updated++;
    touched.add(localDate);
    touched.add(existing.localDate);
  }

  const deleted: IngestDeleteResult[] = [];
  const validRemovals = removals.filter((r): r is string => typeof r === "string" && EXTERNAL_ID_PATTERN.test(r));
  const known = validRemovals.length ? await tx.select().from(deviceWorkouts).where(and(scope, inArray(deviceWorkouts.externalId, validRemovals))) : [];
  const byExternal = new Map(known.map((k) => [k.externalId, k]));
  for (let i = 0; i < removals.length; i++) {
    const r = removals[i];
    if (typeof r !== "string" || !EXTERNAL_ID_PATTERN.test(r)) {
      deleted.push({ index: i, externalId: null, status: "rejected", error: "invalid_external_id" });
      continue;
    }
    const row = byExternal.get(r);
    if (!row) {
      deleted.push({ index: i, externalId: r, status: "not_found" });
      continue;
    }
    byExternal.delete(r);
    // The person removed the workout on their phone: the entry goes, and so does the load row that only existed for it.
    await tx.delete(deviceWorkouts).where(eq(deviceWorkouts.id, row.id));
    if (row.activitySessionId) await tx.delete(activitySessions).where(and(eq(activitySessions.id, row.activitySessionId), eq(activitySessions.orgId, conn.orgId)));
    deleted.push({ index: i, externalId: r, status: "deleted" });
    counts.deleted++;
    touched.add(row.localDate);
  }

  // Re-apply the matching rule: the days this batch touched, and the last 30 days (the calendar may have changed since the last sync).
  const dates = [...touched].sort();
  const floor = addDaysYmd(today, -(INGEST_MAX_AGE_DAYS + 1));
  const recent = addDaysYmd(today, -DEVICE_DECISION_MAX_DAYS_BACK);
  const from = dates.length && dates[0] < recent ? (dates[0] < floor ? floor : dates[0]) : recent;
  const to = dates.length && dates[dates.length - 1] > today ? dates[dates.length - 1] : today;
  const match = await rematchWorkouts(tx, { orgId: conn.orgId, athleteId: conn.athleteId, from, to, tz, now });

  await tx.update(deviceConnections).set({ lastSyncAt: now, lastSeenAt: now, updatedAt: now }).where(eq(deviceConnections.id, conn.id));
  const changed = counts.created + counts.updated + counts.deleted + match.attached + match.released + match.duplicates;
  if (changed > 0) {
    // Counts only: never a workout, a heart rate or anything else from the request.
    await audit(tx, { orgId: conn.orgId, actorUserId: null, actorRole: "device" }, "anywhere.device.sync", "device_connection", conn.id, {
      summary: `${DEVICE_PROVIDER_LABEL[conn.provider]} sync: ${counts.created} new, ${counts.updated} changed, ${counts.deleted} removed, ${counts.rejected} refused. Matching: ${match.attached} attached, ${match.released} released, ${match.duplicates} second recordings.`,
    });
  }
  return { ok: true, results, deleted, counts, match, serverTime: now };
}
