import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WorkoutActivityType } from '../node_modules/@kingstinct/react-native-healthkit/src/generated/healthkit.generated';
import {
  activityTypeToSend,
  CONTRACT_ACTIVITY_TYPES,
  CONTRACT_EQUIVALENTS,
  distanceQuantityFor,
  HEALTHKIT_ACTIVITY_NAMES,
  QUANTITY_DISTANCE_CYCLING,
  QUANTITY_DISTANCE_SWIMMING,
  QUANTITY_DISTANCE_WALKING_RUNNING,
  READ_TYPES,
} from '../src/core/activityTypes';
import { mapWorkout, measure } from '../src/core/mapWorkout';
import type { WorkoutStatistics } from '../src/core/ports';
import { sourceNameToSend } from '../src/core/sourceName';
import { healthWorkout } from './support/fakes';

const none: WorkoutStatistics = { avgHeartRateBpm: null, maxHeartRateBpm: null, activeEnergyKcal: null, distanceMeters: null };
const code = (name: string) => Number(Object.entries(HEALTHKIT_ACTIVITY_NAMES).find(([, n]) => n === name)![0]);
const sent = (...args: Parameters<typeof mapWorkout>) => {
  const result = mapWorkout(...args);
  if (!result.ok) throw new Error(`skipped: ${result.reason}`);
  return result.workout;
};

describe('activity types', () => {
  it('has the 31 names of section 8 of the contract, as the Hub document lists them', () => {
    expect(CONTRACT_ACTIVITY_TYPES).toHaveLength(31);
    // The Hub's own document, when this repository is checked out whole.
    const contract = readFileSync(new URL('../../teamwork-hub/docs/DEVICE-API.md', import.meta.url), 'utf8');
    const section8 = contract.slice(contract.indexOf('## 8. Activity types'), contract.indexOf('## 9. Error codes'));
    const listed = section8.slice(0, section8.indexOf('Matching ignores case')).match(/`([a-z_]+)`/g)!.map((s) => s.slice(1, -1));
    expect([...CONTRACT_ACTIVITY_TYPES]).toEqual(listed);
  });

  it('knows the same activity numbers and names as the HealthKit library', () => {
    const library = Object.fromEntries(Object.entries(WorkoutActivityType).filter(([, v]) => typeof v === 'number').map(([name, v]) => [v as number, name]));
    // HealthKit also has two markers that are never a workout's own type (rest and group).
    delete library[2998];
    delete library[2999];
    expect(HEALTHKIT_ACTIVITY_NAMES).toEqual(library);
  });

  it('sends the contract name for each HealthKit type that has a direct equivalent', () => {
    const expected: Record<string, string> = {
      running: 'running',
      walking: 'walking',
      hiking: 'hiking',
      cycling: 'cycling',
      swimming: 'swimming',
      rowing: 'rowing',
      traditionalStrengthTraining: 'strength_training',
      functionalStrengthTraining: 'strength_training',
      coreTraining: 'core_training',
      highIntensityIntervalTraining: 'hiit',
      crossTraining: 'cross_training',
      flexibility: 'flexibility',
      jumpRope: 'jump_rope',
      stairClimbing: 'stair_climbing',
      elliptical: 'elliptical',
      basketball: 'basketball',
      soccer: 'soccer',
      americanFootball: 'football',
      baseball: 'baseball',
      softball: 'softball',
      volleyball: 'volleyball',
      tennis: 'tennis',
      pickleball: 'pickleball',
      lacrosse: 'lacrosse',
      hockey: 'hockey',
      trackAndField: 'track_and_field',
      wrestling: 'wrestling',
      martialArts: 'martial_arts',
      gymnastics: 'gymnastics',
      golf: 'golf',
      dance: 'dance',
      other: 'other',
    };
    for (const [healthKitName, contractName] of Object.entries(expected)) {
      expect(activityTypeToSend(code(healthKitName)), healthKitName).toBe(contractName);
    }
    expect(CONTRACT_EQUIVALENTS).toEqual(expected);
  });

  it('can produce every one of the contract names, and each equivalent is a contract name', () => {
    const reachable = new Set(Object.keys(HEALTHKIT_ACTIVITY_NAMES).map((c) => activityTypeToSend(Number(c))));
    for (const name of CONTRACT_ACTIVITY_TYPES) expect(reachable.has(name), name).toBe(true);
    for (const name of Object.values(CONTRACT_EQUIVALENTS)) expect(CONTRACT_ACTIVITY_TYPES).toContain(name);
    for (const healthKitName of Object.keys(CONTRACT_EQUIVALENTS)) expect(Object.values(HEALTHKIT_ACTIVITY_NAMES)).toContain(healthKitName);
  });

  it("sends HealthKit's own name when there is no equivalent, which the Hub keeps or files itself", () => {
    expect(activityTypeToSend(code('yoga'))).toBe('yoga');
    expect(activityTypeToSend(code('pilates'))).toBe('pilates');
    expect(activityTypeToSend(code('badminton'))).toBe('badminton');
    expect(activityTypeToSend(code('mixedCardio'))).toBe('mixedCardio');
    expect(activityTypeToSend(code('wheelchairRunPace'))).toBe('wheelchairRunPace');
  });

  it('sends "other" for a number it does not know, and always 1 to 60 safe characters', () => {
    expect(activityTypeToSend(9999)).toBe('other');
    expect(activityTypeToSend(0)).toBe('other');
    expect(activityTypeToSend(Number.NaN)).toBe('other');
    for (const c of Object.keys(HEALTHKIT_ACTIVITY_NAMES)) {
      expect(activityTypeToSend(Number(c))).toMatch(/^[A-Za-z_]{1,60}$/);
    }
  });

  it('asks HealthKit for workouts and five quantities, and nothing else', () => {
    expect([...READ_TYPES]).toEqual([
      'HKWorkoutTypeIdentifier',
      'HKQuantityTypeIdentifierHeartRate',
      'HKQuantityTypeIdentifierActiveEnergyBurned',
      'HKQuantityTypeIdentifierDistanceWalkingRunning',
      'HKQuantityTypeIdentifierDistanceCycling',
      'HKQuantityTypeIdentifierDistanceSwimming',
    ]);
  });

  it('reads distance from the quantity HealthKit files it under', () => {
    expect(distanceQuantityFor(code('running'))).toBe(QUANTITY_DISTANCE_WALKING_RUNNING);
    expect(distanceQuantityFor(code('hiking'))).toBe(QUANTITY_DISTANCE_WALKING_RUNNING);
    expect(distanceQuantityFor(code('soccer'))).toBe(QUANTITY_DISTANCE_WALKING_RUNNING);
    expect(distanceQuantityFor(code('cycling'))).toBe(QUANTITY_DISTANCE_CYCLING);
    expect(distanceQuantityFor(code('handCycling'))).toBe(QUANTITY_DISTANCE_CYCLING);
    expect(distanceQuantityFor(code('swimming'))).toBe(QUANTITY_DISTANCE_SWIMMING);
    expect(distanceQuantityFor(12345)).toBe(QUANTITY_DISTANCE_WALKING_RUNNING);
  });
});

describe('one HealthKit workout to one contract workout', () => {
  it('maps every field, in the contract units', () => {
    const workout = healthWorkout(1, '2026-12-14T21:05:00.000Z', 58, { activityTypeCode: code('traditionalStrengthTraining'), activeDurationSeconds: 3301.4 });
    const result = mapWorkout(workout, { avgHeartRateBpm: 131.6, maxHeartRateBpm: 172.2, activeEnergyKcal: 412.5, distanceMeters: 1234.4 });
    expect(result).toEqual({
      ok: true,
      workout: {
        externalId: '00000000-0000-4000-8000-000000000001',
        activityType: 'strength_training',
        startedAt: '2026-12-14T21:05:00.000Z',
        endedAt: '2026-12-14T22:03:00.000Z',
        durationSeconds: 3301,
        avgHeartRate: 132,
        maxHeartRate: 172,
        activeEnergyKcal: 413,
        distanceMeters: 1234,
        sourceName: 'Apple Watch',
      },
    });
  });

  it('sends exactly the contract fields and no others', () => {
    const workout = sent(healthWorkout(1, '2026-12-14T21:05:00Z', 30), none);
    expect(Object.keys(workout).sort()).toEqual(
      ['activeEnergyKcal', 'activityType', 'avgHeartRate', 'distanceMeters', 'durationSeconds', 'endedAt', 'externalId', 'maxHeartRate', 'sourceName', 'startedAt'].sort(),
    );
  });

  it('writes times as ISO 8601 in UTC with Z, whatever the phone time zone', () => {
    const workout = sent(healthWorkout(1, '2026-12-14T16:05:00-05:00', 30), none);
    expect(workout.startedAt).toBe('2026-12-14T21:05:00.000Z');
    expect(workout.endedAt).toBe('2026-12-14T21:35:00.000Z');
    expect(workout.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('sends active time, not the time from start to end', () => {
    // 60 minutes on the clock, paused for 15 of them.
    const workout = sent(healthWorkout(1, '2026-12-14T21:00:00Z', 60, { activeDurationSeconds: 45 * 60 }), none);
    expect(workout.durationSeconds).toBe(2700);
    expect((Date.parse(workout.endedAt) - Date.parse(workout.startedAt)) / 1000).toBe(3600);
  });

  it('sends null, never 0, for a value HealthKit does not have', () => {
    const workout = sent(healthWorkout(1, '2026-12-14T21:00:00Z', 30), none);
    expect(workout).toMatchObject({ avgHeartRate: null, maxHeartRate: null, activeEnergyKcal: null, distanceMeters: null });
  });

  it('sends null when HealthKit reports a zero or a value that rounds to zero', () => {
    const workout = sent(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { totalEnergyKcal: 0, totalDistanceMeters: 0 }), {
      avgHeartRateBpm: 0,
      maxHeartRateBpm: 0,
      activeEnergyKcal: 0.2,
      distanceMeters: 0.4,
    });
    expect(workout).toMatchObject({ avgHeartRate: null, maxHeartRate: null, activeEnergyKcal: null, distanceMeters: null });
    expect(JSON.stringify(workout)).not.toMatch(/":0[,}]/);
  });

  it('rounds to whole numbers the way the Hub does', () => {
    expect(measure(131.5, { min: 25, max: 250 })).toBe(132);
    expect(measure(131.49, { min: 25, max: 250 })).toBe(131);
    expect(measure(0.5, { min: 1, max: 20_000 })).toBe(1);
    expect(measure(0.49, { min: 1, max: 20_000 })).toBeNull();
    expect(measure(Number.NaN, { min: 1, max: 20_000 })).toBeNull();
    expect(measure(Number.POSITIVE_INFINITY, { min: 1, max: 20_000 })).toBeNull();
    expect(measure(undefined, { min: 1, max: 20_000 })).toBeNull();
  });

  it('sends null for a reading outside what the Hub accepts instead of losing the workout', () => {
    const workout = sent(healthWorkout(1, '2026-12-14T21:00:00Z', 30), { avgHeartRateBpm: 24, maxHeartRateBpm: 251, activeEnergyKcal: 20_001, distanceMeters: 1_000_001 });
    expect(workout).toMatchObject({ avgHeartRate: null, maxHeartRate: null, activeEnergyKcal: null, distanceMeters: null });
    const edges = sent(healthWorkout(2, '2026-12-14T21:00:00Z', 30), { avgHeartRateBpm: 25, maxHeartRateBpm: 250, activeEnergyKcal: 20_000, distanceMeters: 1_000_000 });
    expect(edges).toMatchObject({ avgHeartRate: 25, maxHeartRate: 250, activeEnergyKcal: 20_000, distanceMeters: 1_000_000 });
  });

  it('drops both heart rates when the average is above the highest', () => {
    const workout = sent(healthWorkout(1, '2026-12-14T21:00:00Z', 30), { ...none, avgHeartRateBpm: 180, maxHeartRateBpm: 150 });
    expect(workout).toMatchObject({ avgHeartRate: null, maxHeartRate: null });
    const equal = sent(healthWorkout(2, '2026-12-14T21:00:00Z', 30), { ...none, avgHeartRateBpm: 150.4, maxHeartRateBpm: 150.2 });
    expect(equal).toMatchObject({ avgHeartRate: 150, maxHeartRate: 150 });
  });

  it("uses the workout's own totals when HealthKit has no statistic", () => {
    const workout = sent(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { totalEnergyKcal: 250.6, totalDistanceMeters: 5012.3 }), none);
    expect(workout).toMatchObject({ activeEnergyKcal: 251, distanceMeters: 5012 });
    const preferStatistic = sent(healthWorkout(2, '2026-12-14T21:00:00Z', 30, { totalEnergyKcal: 250, totalDistanceMeters: 5000 }), { ...none, activeEnergyKcal: 240, distanceMeters: 4900 });
    expect(preferStatistic).toMatchObject({ activeEnergyKcal: 240, distanceMeters: 4900 });
  });

  it('never sends a workout without an end', () => {
    expect(mapWorkout(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { endDate: null }), none)).toEqual({ ok: false, reason: 'no_end' });
    expect(mapWorkout(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { endDate: new Date(Number.NaN) }), none)).toEqual({ ok: false, reason: 'no_end' });
    expect(mapWorkout(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { endDate: new Date('2026-12-14T21:00:00Z') }), none)).toEqual({ ok: false, reason: 'no_end' });
    expect(mapWorkout(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { endDate: new Date('2026-12-14T20:00:00Z') }), none)).toEqual({ ok: false, reason: 'no_end' });
  });

  it('does not send a workout with no start, no active time, or an id the Hub cannot take', () => {
    expect(mapWorkout(healthWorkout(1, 'not a time', 30), none)).toEqual({ ok: false, reason: 'no_start' });
    expect(mapWorkout(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { activeDurationSeconds: null }), none)).toEqual({ ok: false, reason: 'no_duration' });
    expect(mapWorkout(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { activeDurationSeconds: 0.4 }), none)).toEqual({ ok: false, reason: 'no_duration' });
    expect(mapWorkout(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { activeDurationSeconds: 0.5 }), none)).toMatchObject({ ok: true, workout: { durationSeconds: 1 } });
    expect(mapWorkout(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { uuid: 'has spaces' }), none)).toEqual({ ok: false, reason: 'bad_id' });
    expect(mapWorkout(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { uuid: '' }), none)).toEqual({ ok: false, reason: 'bad_id' });
  });

  it('accepts a HealthKit UUID as the external id, unchanged', () => {
    const uuid = 'B3F1A0C2-7D4E-4F5A-9B6C-0D2E77AC1F00';
    expect(sent(healthWorkout(1, '2026-12-14T21:00:00Z', 30, { uuid }), none).externalId).toBe(uuid);
  });
});

describe('source name', () => {
  const apple = 'com.apple.health.9F1C2D3E-0000-4000-8000-000000000000';

  it("never sends the name a person gave their device", () => {
    expect(sourceNameToSend({ sourceName: 'Ava’s Apple Watch', sourceBundleId: apple, productType: 'Watch7,5' })).toBe('Apple Watch');
    expect(sourceNameToSend({ sourceName: 'Chris’s iPhone', sourceBundleId: apple, productType: 'iPhone16,2' })).toBe('iPhone');
    expect(sourceNameToSend({ sourceName: 'Family iPad', sourceBundleId: apple, productType: 'iPad14,1' })).toBe('iPad');
    // Apple's recorder on hardware this app does not know, or a workout typed into the Health app.
    expect(sourceNameToSend({ sourceName: 'Ava’s Thing', sourceBundleId: apple, productType: null })).toBe('Apple Health');
    expect(sourceNameToSend({ sourceName: 'Health', sourceBundleId: 'com.apple.Health', productType: 'iPhone16,2' })).toBe('iPhone');
  });

  it("sends another app's name, which is a product name", () => {
    expect(sourceNameToSend({ sourceName: 'Sample Run Tracker', sourceBundleId: 'example.tracker.app', productType: 'iPhone16,2' })).toBe('Sample Run Tracker');
    expect(sourceNameToSend({ sourceName: '  Sample\tRun\nTracker  ', sourceBundleId: 'example.tracker.app', productType: 'Watch7,5' })).toBe('Sample Run Tracker');
  });

  it('sends null rather than guess when it cannot tell what recorded the workout', () => {
    expect(sourceNameToSend({ sourceName: 'Ava’s Apple Watch', sourceBundleId: null, productType: null })).toBeNull();
    expect(sourceNameToSend({ sourceName: '', sourceBundleId: 'example.tracker.app', productType: null })).toBeNull();
    expect(sourceNameToSend({ sourceName: null, sourceBundleId: null, productType: 'Watch7,5' })).toBe('Apple Watch');
  });

  it('keeps to 80 characters without cutting a character in half', () => {
    const long = sourceNameToSend({ sourceName: 'A'.repeat(79) + '😀😀', sourceBundleId: 'example.tracker.app', productType: null })!;
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long).toBe('A'.repeat(79));
    expect(sourceNameToSend({ sourceName: 'B'.repeat(200), sourceBundleId: 'example.tracker.app', productType: null })).toHaveLength(80);
  });

  it('is not fooled by an app whose identifier only looks like Apple', () => {
    expect(sourceNameToSend({ sourceName: 'Sample App', sourceBundleId: 'com.applesauce.tracker', productType: 'iPhone16,2' })).toBe('Sample App');
  });
});
