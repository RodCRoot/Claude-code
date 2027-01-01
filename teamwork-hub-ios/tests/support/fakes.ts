import type { Connection, HubClient, HubFailure, HubResult, HubWorkout, MeAnswer, PairAnswer, WorkoutsAnswer, WorkoutsRequest } from '../../src/core/hubClient';
import { AnchorNotUsableError, type Clock, type HealthSource, type HealthWorkout, type SecureStore, type StateStore, type WorkoutQuery, type WorkoutQueryResult, type WorkoutStatistics } from '../../src/core/ports';

/** Fakes shared by the unit tests and by `scripts/contract-check.ts`. Synthetic data only. */

export class FakeClock implements Clock {
  private ms: number;
  constructor(start: string | Date) {
    this.ms = new Date(start).getTime();
  }
  now(): Date {
    return new Date(this.ms);
  }
  advance(ms: number): void {
    this.ms += ms;
  }
  set(time: string | Date): void {
    this.ms = new Date(time).getTime();
  }
}

export class MemorySecureStore implements SecureStore {
  readonly items = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.items.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.items.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.items.delete(key);
  }
}

export class MemoryStateStore implements StateStore {
  value: string | null = null;
  writes = 0;
  failReads = false;
  async read(): Promise<string | null> {
    if (this.failReads) throw new Error('storage locked');
    return this.value;
  }
  async write(value: string): Promise<void> {
    this.value = value;
    this.writes += 1;
  }
  async clear(): Promise<void> {
    this.value = null;
  }
}

const NO_STATISTICS: WorkoutStatistics = { avgHeartRateBpm: null, maxHeartRateBpm: null, activeEnergyKcal: null, distanceMeters: null };

/**
 * A stand-in for the phone's Health store: a list of workouts plus a change log, read through
 * an anchor the way HealthKit's anchored query is. `add` and `remove` are what a watch or the
 * person would do; `rewrite` re-reports an existing id with new values.
 */
export class FakeHealthSource implements HealthSource {
  private readonly workouts = new Map<string, { workout: HealthWorkout; statistics: WorkoutStatistics }>();
  private readonly log: { seq: number; kind: 'added' | 'deleted'; uuid: string }[] = [];
  private seq = 0;
  queries: WorkoutQuery[] = [];
  statisticsCalls = 0;
  failNextQuery = false;
  failStatisticsFor: string | null = null;

  add(workout: HealthWorkout, statistics: Partial<WorkoutStatistics> = {}): void {
    this.workouts.set(workout.uuid, { workout, statistics: { ...NO_STATISTICS, ...statistics } });
    this.log.push({ seq: ++this.seq, kind: 'added', uuid: workout.uuid });
  }

  rewrite(uuid: string, change: Partial<HealthWorkout>, statistics: Partial<WorkoutStatistics> = {}): void {
    const existing = this.workouts.get(uuid);
    if (!existing) throw new Error(`no workout ${uuid}`);
    this.add({ ...existing.workout, ...change }, { ...existing.statistics, ...statistics });
  }

  remove(uuid: string): void {
    this.workouts.delete(uuid);
    this.log.push({ seq: ++this.seq, kind: 'deleted', uuid });
  }

  async queryWorkouts(query: WorkoutQuery): Promise<WorkoutQueryResult> {
    this.queries.push(query);
    if (this.failNextQuery) {
      this.failNextQuery = false;
      throw new Error('protected data unavailable');
    }
    const after = query.anchor === null ? 0 : Number(query.anchor);
    if (Number.isNaN(after)) throw new AnchorNotUsableError();
    const changes = this.log.filter((entry) => entry.seq > after);
    const addedIds = new Set(changes.filter((c) => c.kind === 'added').map((c) => c.uuid));
    const workouts = [...addedIds]
      .map((uuid) => this.workouts.get(uuid)?.workout)
      .filter((w): w is HealthWorkout => w !== undefined && w.startDate.getTime() >= query.startedOnOrAfter.getTime());
    const deletedIds = [...new Set(changes.filter((c) => c.kind === 'deleted' && !this.workouts.has(c.uuid)).map((c) => c.uuid))];
    return { workouts, deletedIds, newAnchor: String(this.seq) };
  }

  async statisticsFor(workout: HealthWorkout): Promise<WorkoutStatistics> {
    this.statisticsCalls += 1;
    if (this.failStatisticsFor === workout.uuid) throw new Error('protected data unavailable');
    return this.workouts.get(workout.uuid)?.statistics ?? NO_STATISTICS;
  }
}

/** A synthetic workout. `id` becomes a UUID-shaped id so tests read easily. */
export function healthWorkout(id: number, start: string, minutes: number, more: Partial<HealthWorkout> = {}): HealthWorkout {
  const startDate = new Date(start);
  return {
    uuid: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    activityTypeCode: 37,
    startDate,
    endDate: new Date(startDate.getTime() + minutes * 60_000),
    activeDurationSeconds: minutes * 60,
    totalEnergyKcal: null,
    totalDistanceMeters: null,
    sourceName: 'Sample Watch',
    sourceBundleId: 'com.apple.health.00000000-0000-0000-0000-000000000000',
    productType: 'Watch7,5',
    ...more,
  };
}
export const uuidFor = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;

type Route = 'pair' | 'me' | 'postWorkouts' | 'unpair';

/**
 * A stand-in for the Hub that follows docs/DEVICE-API.md closely enough to drive the sync
 * engine: it keeps workouts by `externalId`, answers created / updated / unchanged / rejected,
 * refuses zeros, the future and the too old, and can be told to fail or to lose an answer.
 */
export class FakeHub implements HubClient {
  readonly stored = new Map<string, HubWorkout>();
  readonly calls: { route: Route; body?: WorkoutsRequest }[] = [];
  syncEnabled = true;
  validToken: string | null = 'tok_' + 'a'.repeat(39);
  pairAnswer: HubResult<PairAnswer> = {
    ok: true,
    value: { token: 'tok_' + 'a'.repeat(39), connectionId: '11111111-1111-4111-8111-111111111111', athleteFirstName: 'Ava', organizationName: 'Sample Gym', provider: 'apple_health' },
  };
  private readonly failures: { route: Route; failure: HubFailure; afterStoring: boolean }[] = [];

  constructor(private readonly clock: Clock) {}

  /** The next call to `route` fails this way without the Hub doing anything. */
  failNext(route: Route, failure: HubFailure): void {
    this.failures.push({ route, failure, afterStoring: false });
  }
  /** The next workouts request is stored by the Hub, but its answer never reaches the phone. */
  loseNextAnswer(): void {
    this.failures.push({ route: 'postWorkouts', failure: { kind: 'network' }, afterStoring: true });
  }
  private takeFailure(route: Route): { failure: HubFailure; afterStoring: boolean } | null {
    const at = this.failures.findIndex((f) => f.route === route);
    return at === -1 ? null : this.failures.splice(at, 1)[0]!;
  }
  private unauthorized<T>(connection: Connection): HubResult<T> | null {
    return connection.token === this.validToken ? null : { ok: false, failure: { kind: 'refused', code: 'unauthorized', status: 401, retryAfterSeconds: null } };
  }
  postedWorkouts(): HubWorkout[][] {
    return this.calls.filter((c) => c.route === 'postWorkouts').map((c) => c.body?.workouts ?? []);
  }
  count(route: Route): number {
    return this.calls.filter((c) => c.route === route).length;
  }

  async pair(): Promise<HubResult<PairAnswer>> {
    this.calls.push({ route: 'pair' });
    const failure = this.takeFailure('pair');
    if (failure) return { ok: false, failure: failure.failure };
    if (this.pairAnswer.ok) this.validToken = this.pairAnswer.value.token;
    return this.pairAnswer;
  }

  async me(connection: Connection): Promise<HubResult<MeAnswer>> {
    this.calls.push({ route: 'me' });
    const failure = this.takeFailure('me');
    if (failure) return { ok: false, failure: failure.failure };
    const refused = this.unauthorized<MeAnswer>(connection);
    if (refused) return refused;
    return {
      ok: true,
      value: {
        athleteFirstName: 'Ava',
        organizationName: 'Sample Gym',
        provider: 'apple_health',
        deviceLabel: 'iPhone',
        syncEnabled: this.syncEnabled,
        lastSyncAt: null,
        newestWorkoutEndedAt: null,
        newestWorkoutReceivedAt: null,
        serverTime: this.clock.now().toISOString(),
      },
    };
  }

  async postWorkouts(connection: Connection, body: WorkoutsRequest): Promise<HubResult<WorkoutsAnswer>> {
    this.calls.push({ route: 'postWorkouts', body: JSON.parse(JSON.stringify(body)) as WorkoutsRequest });
    const failure = this.takeFailure('postWorkouts');
    if (failure && !failure.afterStoring) return { ok: false, failure: failure.failure };
    const refused = this.unauthorized<WorkoutsAnswer>(connection);
    if (refused) return refused;
    if (!this.syncEnabled) return { ok: false, failure: { kind: 'refused', code: 'sync_paused', status: 403, retryAfterSeconds: null } };
    const workouts = body.workouts ?? [];
    const deleted = body.deleted ?? [];
    if (workouts.length > 100 || deleted.length > 100) return { ok: false, failure: { kind: 'refused', code: 'too_many_items', status: 413, retryAfterSeconds: null } };

    const now = this.clock.now().getTime();
    const counts = { created: 0, updated: 0, unchanged: 0, rejected: 0, deleted: 0 };
    const results: WorkoutsAnswer['results'] = workouts.map((w, index) => {
      const error = this.check(w, now);
      if (error) {
        counts.rejected += 1;
        return { index, externalId: w.externalId, status: 'rejected', error };
      }
      const existing = this.stored.get(w.externalId);
      const status = !existing ? 'created' : JSON.stringify(existing) === JSON.stringify(w) ? 'unchanged' : 'updated';
      this.stored.set(w.externalId, w);
      counts[status] += 1;
      return { index, externalId: w.externalId, status };
    });
    const removed: WorkoutsAnswer['deleted'] = deleted.map((externalId, index) => {
      if (!this.stored.delete(externalId)) return { index, externalId, status: 'not_found' };
      counts.deleted += 1;
      return { index, externalId, status: 'deleted' };
    });
    if (failure) return { ok: false, failure: failure.failure };
    return { ok: true, value: { results, deleted: removed, counts, serverTime: new Date(now).toISOString() } };
  }

  async unpair(connection: Connection): Promise<HubResult<{ ok: true }>> {
    this.calls.push({ route: 'unpair' });
    const failure = this.takeFailure('unpair');
    if (failure) return { ok: false, failure: failure.failure };
    const refused = this.unauthorized<{ ok: true }>(connection);
    if (refused) return refused;
    this.validToken = null;
    return { ok: true, value: { ok: true } };
  }

  private check(w: HubWorkout, now: number): string | null {
    const start = Date.parse(w.startedAt);
    const end = Date.parse(w.endedAt);
    if (Number.isNaN(start) || Number.isNaN(end)) return 'invalid_time';
    if (end <= start) return 'end_before_start';
    if (end - start > 86_400_000) return 'too_long';
    if (!Number.isInteger(w.durationSeconds) || w.durationSeconds < 1 || w.durationSeconds > (end - start) / 1000 + 60) return 'invalid_duration';
    const bad = (v: number | null, min: number, max: number) => v !== null && (!Number.isInteger(v) || v < min || v > max);
    if (bad(w.avgHeartRate, 25, 250) || bad(w.maxHeartRate, 25, 250)) return 'invalid_heart_rate';
    if (w.avgHeartRate !== null && w.maxHeartRate !== null && w.avgHeartRate > w.maxHeartRate) return 'invalid_heart_rate';
    if (bad(w.activeEnergyKcal, 1, 20_000)) return 'invalid_active_energy';
    if (bad(w.distanceMeters, 1, 1_000_000)) return 'invalid_distance';
    if (start > now + 300_000 || end > now + 300_000) return 'in_future';
    if (start < now - 90 * 86_400_000) return 'too_old';
    return null;
  }
}
