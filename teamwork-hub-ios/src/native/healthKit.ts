import {
  clearBackgroundTypes,
  configureBackgroundTypes,
  isHealthDataAvailable,
  queryWorkoutSamplesWithAnchor,
  requestAuthorization,
  subscribeToChanges,
  UpdateFrequency,
} from '@kingstinct/react-native-healthkit';

import { distanceQuantityFor, QUANTITY_ACTIVE_ENERGY, QUANTITY_HEART_RATE, READ_TYPES, WORKOUT_TYPE } from '../core/activityTypes';
import { AnchorNotUsableError, type HealthSource, type HealthWorkout, type WorkoutQuery, type WorkoutQueryResult, type WorkoutStatistics } from '../core/ports';

/**
 * The only file that talks to HealthKit. It reads; it never asks for permission to write and
 * never saves or deletes anything. Everything it reads about a workout is listed in
 * `HealthWorkout` and `WorkoutStatistics`; nothing else leaves this file.
 */

type WorkoutProxy = Awaited<ReturnType<typeof queryWorkoutSamplesWithAnchor>>['workouts'][number];

/** The workouts of the latest query, kept so their statistics can be read without a second query. */
const latest = new Map<string, WorkoutProxy>();

const numberOrNull = (value: number | undefined): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const textOrNull = (value: string | undefined): string | null => (typeof value === 'string' && value !== '' ? value : null);

function toHealthWorkout(proxy: WorkoutProxy): HealthWorkout {
  const end = proxy.endDate;
  const hasEnd = end instanceof Date && !Number.isNaN(end.getTime()) && !proxy.hasUndeterminedDuration;
  return {
    uuid: proxy.uuid,
    activityTypeCode: proxy.workoutActivityType,
    startDate: proxy.startDate,
    endDate: hasEnd ? end : null,
    // HKWorkout.duration, in seconds: the active time, pauses left out.
    activeDurationSeconds: numberOrNull(proxy.duration?.quantity),
    // The library reports these in kilocalories and metres.
    totalEnergyKcal: numberOrNull(proxy.totalEnergyBurned?.quantity),
    totalDistanceMeters: numberOrNull(proxy.totalDistance?.quantity),
    sourceName: textOrNull(proxy.sourceRevision?.source?.name),
    sourceBundleId: textOrNull(proxy.sourceRevision?.source?.bundleIdentifier),
    productType: textOrNull(proxy.sourceRevision?.productType),
  };
}

function release(): void {
  for (const proxy of latest.values()) {
    try {
      proxy.dispose();
    } catch {
      // Already released.
    }
  }
  latest.clear();
}

async function statistic(proxy: WorkoutProxy, quantityType: Parameters<WorkoutProxy['getStatistic']>[0], unit: string) {
  try {
    return await proxy.getStatistic(quantityType, unit);
  } catch {
    // One statistic that cannot be read is an unknown value, not a reason to hold every workout back.
    return undefined;
  }
}

export const healthSource: HealthSource = {
  async queryWorkouts(query: WorkoutQuery): Promise<WorkoutQueryResult> {
    release();
    let answer: Awaited<ReturnType<typeof queryWorkoutSamplesWithAnchor>>;
    try {
      answer = await queryWorkoutSamplesWithAnchor({
        limit: 0, // all of them; the sync sorts and batches
        anchor: query.anchor ?? undefined,
        filter: { date: { startDate: query.startedOnOrAfter } },
      });
    } catch (error) {
      // The library's own wording when the saved anchor does not decode (see its Anchors.swift).
      const message = error instanceof Error ? error.message : '';
      if (query.anchor !== null && /Invalid base64 string|Error recreating/.test(message)) throw new AnchorNotUsableError();
      throw error;
    }
    for (const proxy of answer.workouts) latest.set(proxy.uuid, proxy);
    return {
      workouts: answer.workouts.map(toHealthWorkout),
      deletedIds: answer.deletedSamples.map((deleted) => deleted.uuid),
      newAnchor: answer.newAnchor,
    };
  },

  async statisticsFor(workout: HealthWorkout): Promise<WorkoutStatistics> {
    const proxy = latest.get(workout.uuid);
    if (!proxy) return { avgHeartRateBpm: null, maxHeartRateBpm: null, activeEnergyKcal: null, distanceMeters: null };
    const [heart, energy, distance] = await Promise.all([
      statistic(proxy, QUANTITY_HEART_RATE, 'count/min'),
      statistic(proxy, QUANTITY_ACTIVE_ENERGY, 'kcal'),
      statistic(proxy, distanceQuantityFor(workout.activityTypeCode), 'm'),
    ]);
    return {
      avgHeartRateBpm: numberOrNull(heart?.averageQuantity?.quantity),
      maxHeartRateBpm: numberOrNull(heart?.maximumQuantity?.quantity),
      activeEnergyKcal: numberOrNull(energy?.sumQuantity?.quantity),
      distanceMeters: numberOrNull(distance?.sumQuantity?.quantity),
    };
  },
};

/** False on a device without Apple Health. */
export function healthIsAvailable(): boolean {
  try {
    return isHealthDataAvailable();
  } catch {
    return false;
  }
}

/**
 * Show Apple's permission sheet: read access to workouts and the five quantities in
 * `READ_TYPES`, and nothing to write. Resolves when the sheet has been dealt with. iOS does not
 * say what the person chose for reading, so this returns nothing.
 */
export async function askToReadWorkouts(): Promise<void> {
  await requestAuthorization({ toRead: READ_TYPES });
}

/** Ask the phone to wake this app when a workout is saved or deleted. Kept across restarts by the library. */
export async function turnOnBackgroundDelivery(): Promise<void> {
  await configureBackgroundTypes([WORKOUT_TYPE], UpdateFrequency.immediate);
}

export async function turnOffBackgroundDelivery(): Promise<void> {
  await clearBackgroundTypes();
}

/** Call `listener` whenever HealthKit reports that workouts changed. Returns a function that stops it. */
export function onWorkoutsChanged(listener: () => void): () => void {
  const subscription = subscribeToChanges(WORKOUT_TYPE, () => listener());
  return () => {
    try {
      subscription.remove();
    } catch {
      // Already stopped.
    }
  };
}
