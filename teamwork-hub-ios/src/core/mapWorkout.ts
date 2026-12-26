import { activityTypeToSend } from './activityTypes';
import type { HubWorkout } from './hubClient';
import type { HealthWorkout, WorkoutStatistics } from './ports';
import { sourceNameToSend } from './sourceName';

/**
 * One HealthKit workout to one contract workout (docs/DEVICE-API.md, section 6).
 *
 * Units: seconds, beats per minute, kilocalories, metres; all whole numbers. A value HealthKit
 * does not have, and a value the Hub would refuse (a zero, or a number outside its range), is
 * sent as null: "not known" is never a 0, and one odd reading never costs the whole workout.
 */

/** The Hub's limits (section 6 and `device-common.ts` in the Hub). */
export const LIMITS = {
  heartRate: { min: 25, max: 250 },
  activeEnergyKcal: { min: 1, max: 20_000 },
  distanceMeters: { min: 1, max: 1_000_000 },
  durationSeconds: { min: 1, max: 86_400 },
} as const;

export const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export type SkipReason =
  /** HealthKit gave no end, or an end that is not after the start. A workout without an end is never sent. */
  | 'no_end'
  /** The start is not a real time. */
  | 'no_start'
  /** The active time is missing or rounds to less than one second. */
  | 'no_duration'
  /** The id is not one the Hub accepts. Cannot happen for a HealthKit UUID. */
  | 'bad_id';

export type MapResult = { ok: true; workout: HubWorkout } | { ok: false; reason: SkipReason };

const isTime = (d: Date | null | undefined): d is Date => d instanceof Date && !Number.isNaN(d.getTime());

/** Round to a whole number; null when missing or outside what the Hub accepts. Zero is outside every range. */
export function measure(value: number | null | undefined, range: { min: number; max: number }): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded >= range.min && rounded <= range.max ? rounded : null;
}

/** The first candidate that is a usable measurement. */
function firstMeasure(candidates: readonly (number | null | undefined)[], range: { min: number; max: number }): number | null {
  for (const candidate of candidates) {
    const value = measure(candidate, range);
    if (value !== null) return value;
  }
  return null;
}

export function mapWorkout(workout: HealthWorkout, statistics: WorkoutStatistics): MapResult {
  if (!EXTERNAL_ID_PATTERN.test(workout.uuid)) return { ok: false, reason: 'bad_id' };
  if (!isTime(workout.startDate)) return { ok: false, reason: 'no_start' };
  if (!isTime(workout.endDate) || workout.endDate.getTime() <= workout.startDate.getTime()) return { ok: false, reason: 'no_end' };

  const seconds = workout.activeDurationSeconds;
  if (seconds === null || !Number.isFinite(seconds) || Math.round(seconds) < LIMITS.durationSeconds.min) return { ok: false, reason: 'no_duration' };

  let avgHeartRate = measure(statistics.avgHeartRateBpm, LIMITS.heartRate);
  let maxHeartRate = measure(statistics.maxHeartRateBpm, LIMITS.heartRate);
  if (avgHeartRate !== null && maxHeartRate !== null && avgHeartRate > maxHeartRate) {
    // An average above the highest reading is not a measurement. The Hub would refuse the workout for it.
    avgHeartRate = null;
    maxHeartRate = null;
  }

  return {
    ok: true,
    workout: {
      externalId: workout.uuid,
      activityType: activityTypeToSend(workout.activityTypeCode),
      startedAt: workout.startDate.toISOString(),
      endedAt: workout.endDate.toISOString(),
      durationSeconds: Math.round(seconds),
      avgHeartRate,
      maxHeartRate,
      // The statistic first; the workout's own total when HealthKit has no statistic for it.
      activeEnergyKcal: firstMeasure([statistics.activeEnergyKcal, workout.totalEnergyKcal], LIMITS.activeEnergyKcal),
      distanceMeters: firstMeasure([statistics.distanceMeters, workout.totalDistanceMeters], LIMITS.distanceMeters),
      sourceName: sourceNameToSend(workout),
    },
  };
}
