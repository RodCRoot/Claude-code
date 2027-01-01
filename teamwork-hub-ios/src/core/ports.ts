/**
 * The small interfaces the sync logic depends on. Everything in `src/core` is plain TypeScript
 * with no React Native import; the native side provides thin adapters for these (see
 * `src/native`), and the tests and the contract script provide fakes.
 */

export interface Clock {
  now(): Date;
}

/** The Keychain. Holds the device token and the Hub address, nothing else. */
export interface SecureStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Ordinary app storage for the sync anchor and progress. One small JSON document. */
export interface StateStore {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  clear(): Promise<void>;
}

/**
 * One workout as HealthKit holds it, reduced to the fields this app may read. The adapter fills
 * it from an `HKWorkout`; nothing else about the workout leaves the native side.
 */
export interface HealthWorkout {
  /** `HKWorkout.uuid`. */
  uuid: string;
  /** `HKWorkoutActivityType` raw value. */
  activityTypeCode: number;
  startDate: Date;
  /** Null when HealthKit gave no usable end. Such a workout is never sent. */
  endDate: Date | null;
  /** `HKWorkout.duration` in seconds: active time, pauses left out. */
  activeDurationSeconds: number | null;
  /** `HKWorkout.totalEnergyBurned` in kilocalories (active energy), when the workout carries it. */
  totalEnergyKcal: number | null;
  /** `HKWorkout.totalDistance` in metres, when the workout carries it. */
  totalDistanceMeters: number | null;
  /** `sourceRevision.source.name`. May be a person's name for a device; see `sourceName.ts`. */
  sourceName: string | null;
  /** `sourceRevision.source.bundleIdentifier`. Used only to tell Apple's recorder from another app; never sent. */
  sourceBundleId: string | null;
  /** `sourceRevision.productType`, for example `Watch7,5`. Used only to choose a product name; never sent. */
  productType: string | null;
}

/** The statistics HealthKit keeps with a workout. A value HealthKit does not have is null, never 0. */
export interface WorkoutStatistics {
  avgHeartRateBpm: number | null;
  maxHeartRateBpm: number | null;
  activeEnergyKcal: number | null;
  distanceMeters: number | null;
}

export interface WorkoutQuery {
  /** The anchor saved after the last complete sync, or null for the first sync. */
  anchor: string | null;
  /** Only workouts that started at or after this time. */
  startedOnOrAfter: Date;
}

export interface WorkoutQueryResult {
  /** Workouts added (or re-reported) since the anchor, in no particular order. */
  workouts: HealthWorkout[];
  /** Ids of workouts deleted on the phone since the anchor. */
  deletedIds: string[];
  /** The anchor to save once everything above has been accepted by the Hub. */
  newAnchor: string;
}

/**
 * Thrown by `queryWorkouts` when the saved anchor itself cannot be used (it was damaged in
 * storage). The sync then starts over as a first sync, which is harmless: the Hub answers
 * "unchanged" for every workout it already has. Any other error means "Apple Health cannot be
 * read right now" and changes nothing.
 */
export class AnchorNotUsableError extends Error {
  constructor() {
    super('The saved anchor cannot be used');
    this.name = 'AnchorNotUsableError';
  }
}

/** HealthKit, as far as this app uses it: an anchored workout query and the statistics of one workout. */
export interface HealthSource {
  queryWorkouts(query: WorkoutQuery): Promise<WorkoutQueryResult>;
  statisticsFor(workout: HealthWorkout): Promise<WorkoutStatistics>;
}
