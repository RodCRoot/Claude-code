import { beforeEach, describe, expect, it } from 'vitest';
import { createTeamworkSync, type TeamworkSync } from '../src/core/app';
import { KEY_HUB, KEY_TOKEN } from '../src/core/credentials';
import type { HubWorkout } from '../src/core/hubClient';
import { backoffMinutes, runSync, type EngineDeps, type SyncOutcome } from '../src/core/syncEngine';
import { initialState, loadStateOrInitial, type SyncState } from '../src/core/syncState';
import { FakeClock, FakeHealthSource, FakeHub, healthWorkout, MemorySecureStore, MemoryStateStore, uuidFor } from './support/fakes';

const NOW = '2026-12-15T18:00:00.000Z';
const MIN = 60_000;
const DAY = 86_400_000;

let clock: FakeClock;
let hubClock: FakeClock;
let hub: FakeHub;
let health: FakeHealthSource;
let secureStore: MemorySecureStore;
let stateStore: MemoryStateStore;
let deps: EngineDeps;

/** A phone that is paired and has been asked for Health permission, with nothing synced yet. */
async function connected(more: Partial<SyncState> = {}) {
  secureStore.items.set(KEY_TOKEN, hub.validToken!);
  secureStore.items.set(KEY_HUB, 'https://hub.example');
  stateStore.value = JSON.stringify({ ...initialState(), healthAsked: true, ...more });
}
const state = () => loadStateOrInitial(stateStore);
const daysAgo = (days: number, hour = 12) => new Date(Date.parse(NOW) - days * DAY + (hour - 18) * 3_600_000).toISOString();
const sync = (trigger: 'manual' | 'foreground' | 'background' = 'foreground') => runSync(deps, trigger);
const synced = (outcome: SyncOutcome) => {
  if (outcome.kind !== 'synced') throw new Error(`expected synced, got ${JSON.stringify(outcome)}`);
  return outcome;
};
const ids = (workouts: HubWorkout[]) => workouts.map((w) => Number(w.externalId.slice(-4)));
/** Advance both clocks: time passes for the phone and the Hub alike. */
const pass = (ms: number) => {
  clock.advance(ms);
  hubClock.advance(ms);
};

beforeEach(() => {
  clock = new FakeClock(NOW);
  hubClock = new FakeClock(NOW);
  hub = new FakeHub(hubClock);
  health = new FakeHealthSource();
  secureStore = new MemorySecureStore();
  stateStore = new MemoryStateStore();
  deps = { clock, secureStore, stateStore, hub, health };
});

describe('before syncing', () => {
  it('does nothing when the phone is not connected', async () => {
    expect(await sync()).toEqual({ kind: 'not_connected' });
    expect(hub.calls).toEqual([]);
    expect(health.queries).toEqual([]);
  });

  it('does not touch HealthKit until the permission sheet has been asked for', async () => {
    await connected({ healthAsked: false });
    health.add(healthWorkout(1, daysAgo(1), 30));
    expect(await sync()).toEqual({ kind: 'needs_health_permission' });
    expect(health.queries).toEqual([]);
    expect(hub.count('postWorkouts')).toBe(0);
    // It did learn who the phone is connected for.
    expect((await state()).profile).toEqual({ athleteFirstName: 'Ava', organizationName: 'Sample Gym', deviceLabel: 'iPhone' });
  });

  it('asks /me before every sync', async () => {
    await connected();
    await sync();
    await sync();
    expect(hub.calls.map((c) => c.route)).toEqual(['me', 'me']);
  });
});

describe('first sync', () => {
  it('sends workouts from the last 30 days, oldest first, and saves the anchor', async () => {
    await connected();
    health.add(healthWorkout(3, daysAgo(2), 45));
    health.add(healthWorkout(1, daysAgo(29), 30));
    health.add(healthWorkout(4, daysAgo(31), 30)); // too far back for a first sync
    health.add(healthWorkout(2, daysAgo(10), 60));

    const outcome = synced(await sync());
    expect(outcome.counts).toEqual({ sent: 3, created: 3, updated: 0, unchanged: 0, rejected: 0, deleted: 0 });
    expect(health.queries).toHaveLength(1);
    expect(health.queries[0]!.anchor).toBeNull();
    expect(health.queries[0]!.startedOnOrAfter.toISOString()).toBe(new Date(Date.parse(NOW) - 30 * DAY).toISOString());
    expect(hub.postedWorkouts()).toHaveLength(1);
    expect(ids(hub.postedWorkouts()[0]!)).toEqual([1, 2, 3]);
    expect(hub.stored.size).toBe(3);

    const saved = await state();
    expect(saved.anchor).toBe('4');
    expect(saved.settled).toEqual({});
    expect(saved.lastSuccessAt).toBe(NOW);
    expect(saved.lastSuccessCounts?.sent).toBe(3);
    expect(saved.everFoundWorkouts).toBe(true);
    expect(saved.problem).toBeNull();
  });

  it('sends more than 100 workouts in requests of at most 100, oldest first across requests', async () => {
    await connected();
    // Added newest first, as a Health store may return them.
    for (let i = 250; i >= 1; i--) health.add(healthWorkout(i, new Date(Date.parse(NOW) - 29 * DAY + i * 60 * MIN).toISOString(), 20));

    const outcome = synced(await sync());
    expect(outcome.counts.sent).toBe(250);
    expect(hub.postedWorkouts().map((b) => b.length)).toEqual([100, 100, 50]);
    expect(ids(hub.postedWorkouts().flat())).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
    expect((await state()).anchor).toBe('250');
  });

  it('finds nothing, sends nothing, and still finishes', async () => {
    await connected();
    const outcome = synced(await sync());
    expect(outcome.counts.sent).toBe(0);
    expect(hub.count('postWorkouts')).toBe(0);
    const saved = await state();
    expect(saved.anchor).toBe('0');
    expect(saved.everFoundWorkouts).toBe(false);
    expect(saved.lastSuccessAt).toBe(NOW);
  });

  it('reads the statistics of each workout it sends', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(1), 30, { activityTypeCode: 13 }), { avgHeartRateBpm: 140.4, maxHeartRateBpm: 171, activeEnergyKcal: 300.5, distanceMeters: 9000 });
    await sync();
    expect(health.statisticsCalls).toBe(1);
    expect(hub.stored.get(uuidFor(1))).toMatchObject({ activityType: 'cycling', avgHeartRate: 140, maxHeartRate: 171, activeEnergyKcal: 301, distanceMeters: 9000, sourceName: 'Apple Watch' });
  });
});

describe('incremental sync', () => {
  beforeEach(async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(3), 30));
    health.add(healthWorkout(2, daysAgo(2), 30));
    await sync();
    pass(60 * MIN);
  });

  it('sends only what was added since the anchor', async () => {
    health.add(healthWorkout(3, new Date(clock.now().getTime() - 40 * MIN).toISOString(), 30));
    const outcome = synced(await sync());
    expect(outcome.counts).toMatchObject({ sent: 1, created: 1 });
    expect(health.queries[1]!.anchor).toBe('2');
    expect(ids(hub.postedWorkouts()[1]!)).toEqual([3]);
    expect((await state()).anchor).toBe('3');
  });

  it('sends nothing when nothing changed', async () => {
    const outcome = synced(await sync());
    expect(outcome.counts.sent).toBe(0);
    expect(hub.count('postWorkouts')).toBe(1);
    expect((await state()).lastSuccessCounts?.sent).toBe(0);
  });

  it('looks back as far as the Hub accepts (90 days) after the first sync, and no further', async () => {
    health.add(healthWorkout(3, new Date(clock.now().getTime() - 60 * DAY).toISOString(), 30)); // synced late from a watch
    health.add(healthWorkout(4, new Date(clock.now().getTime() - 91 * DAY).toISOString(), 30)); // imported old history
    const outcome = synced(await sync());
    expect(health.queries[1]!.startedOnOrAfter.toISOString()).toBe(new Date(clock.now().getTime() - 90 * DAY).toISOString());
    expect(ids(hub.postedWorkouts()[1]!)).toEqual([3]);
    expect(outcome.counts).toMatchObject({ sent: 1, created: 1, rejected: 0 });
  });

  it('tells the Hub about a workout deleted on the phone', async () => {
    health.remove(uuidFor(1));
    const outcome = synced(await sync());
    expect(outcome.counts).toMatchObject({ sent: 0, deleted: 1 });
    expect(hub.calls.at(-1)!.body).toEqual({ deleted: [uuidFor(1)] });
    expect([...hub.stored.keys()]).toEqual([uuidFor(2)]);
    expect((await state()).anchor).toBe('3');
  });

  it('sends a changed workout again under the same id, and the Hub updates it', async () => {
    health.rewrite(uuidFor(2), { endDate: new Date(Date.parse(daysAgo(2)) + 20 * MIN), activeDurationSeconds: 20 * 60 });
    const outcome = synced(await sync());
    expect(outcome.counts).toMatchObject({ sent: 1, created: 0, updated: 1 });
    expect(hub.stored.get(uuidFor(2))!.durationSeconds).toBe(1200);
    expect(hub.stored.size).toBe(2);
  });

  it('does not send a workout that was added and then deleted before the app ran', async () => {
    health.add(healthWorkout(3, new Date(clock.now().getTime() - 40 * MIN).toISOString(), 30));
    health.remove(uuidFor(3));
    const outcome = synced(await sync());
    expect(outcome.counts.sent).toBe(0);
    expect(hub.calls.at(-1)!.body).toEqual({ deleted: [uuidFor(3)] });
    expect(hub.stored.has(uuidFor(3))).toBe(false);
  });

  it('does not send a workout that the same answer from HealthKit also reports as deleted', async () => {
    const gone = healthWorkout(3, new Date(clock.now().getTime() - 40 * MIN).toISOString(), 30);
    deps = { ...deps, health: { queryWorkouts: async () => ({ workouts: [gone], deletedIds: [gone.uuid], newAnchor: '9' }), statisticsFor: (w) => health.statisticsFor(w) } };
    const outcome = synced(await sync());
    expect(outcome.counts.sent).toBe(0);
    expect(hub.calls.at(-1)!.body).toEqual({ deleted: [gone.uuid] });
  });

  it('handles additions, a change and deletions in one sync', async () => {
    health.add(healthWorkout(3, new Date(clock.now().getTime() - 50 * MIN).toISOString(), 30));
    health.rewrite(uuidFor(2), { activeDurationSeconds: 25 * 60 });
    health.remove(uuidFor(1));
    const outcome = synced(await sync());
    expect(outcome.counts).toEqual({ sent: 2, created: 1, updated: 1, unchanged: 0, rejected: 0, deleted: 1 });
    expect([...hub.stored.keys()].sort()).toEqual([uuidFor(2), uuidFor(3)]);
  });
});

describe('what is never sent', () => {
  it('does not send a workout without an end, and sends the rest', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(1), 30, { endDate: null }));
    health.add(healthWorkout(2, daysAgo(1, 14), 30));
    const outcome = synced(await sync());
    expect(outcome).toMatchObject({ counts: { sent: 1, created: 1 }, skipped: 1 });
    expect(ids(hub.postedWorkouts()[0]!)).toEqual([2]);
  });

  it('never puts a 0 on the wire for an unknown value', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(1), 30, { totalDistanceMeters: 0, totalEnergyKcal: 0 }), { avgHeartRateBpm: 0, maxHeartRateBpm: 0 });
    await sync();
    const body = JSON.stringify(hub.calls.at(-1)!.body);
    expect(body).toContain('"avgHeartRate":null');
    expect(body).toContain('"distanceMeters":null');
    expect(body).not.toMatch(/":0[,}]/);
    expect(hub.stored.size).toBe(1);
  });
});

describe('failures keep the anchor where it was', () => {
  beforeEach(async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(3), 30));
    health.add(healthWorkout(2, daysAgo(2), 30));
  });

  it('resends the same batch after a lost answer, and the Hub reports it unchanged', async () => {
    hub.loseNextAnswer();
    const first = await sync();
    expect(first).toEqual({ kind: 'failed', problem: 'unreachable', nextAttemptAt: new Date(Date.parse(NOW) + 1 * MIN).toISOString() });
    expect(hub.stored.size).toBe(2); // the Hub did store it
    expect((await state()).anchor).toBeNull();

    pass(2 * MIN);
    const second = synced(await sync());
    expect(second.counts).toEqual({ sent: 2, created: 0, updated: 0, unchanged: 2, rejected: 0, deleted: 0 });
    expect(hub.postedWorkouts()[1]).toEqual(hub.postedWorkouts()[0]);
    expect((await state()).anchor).toBe('2');
    expect(hub.stored.size).toBe(2);
  });

  it('on no network: keeps everything, waits 1, 5, 15, then 60 minutes between automatic tries', async () => {
    expect([1, 2, 3, 4, 5, 9].map(backoffMinutes)).toEqual([1, 5, 15, 60, 60, 60]);
    const waits: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      hub.failNext('me', { kind: 'network' });
      const outcome = await sync();
      expect(outcome).toMatchObject({ kind: 'failed', problem: 'unreachable' });
      const until = Date.parse((outcome as { nextAttemptAt: string }).nextAttemptAt);
      waits.push((until - clock.now().getTime()) / MIN);
      // One second before the wait is over, an automatic try does nothing at all.
      pass(until - clock.now().getTime() - 1000);
      const before = hub.calls.length;
      expect(await sync('background')).toEqual({ kind: 'waiting', reason: 'backoff', until: new Date(until).toISOString() });
      expect(hub.calls.length).toBe(before);
      pass(1000);
    }
    expect(waits).toEqual([1, 5, 15, 60, 60]);
    expect((await state()).anchor).toBeNull();
    expect(hub.count('postWorkouts')).toBe(0);

    // Then the network is back.
    const outcome = synced(await sync());
    expect(outcome.counts.created).toBe(2);
    expect(await state()).toMatchObject({ failures: 0, notBefore: null, problem: null, anchor: '2' });
  });

  it('lets the person press "Sync now" during the growing wait', async () => {
    hub.failNext('me', { kind: 'network' });
    await sync();
    expect(await sync('foreground')).toMatchObject({ kind: 'waiting', reason: 'backoff' });
    expect(synced(await sync('manual')).counts.created).toBe(2);
  });

  it('on 500: nothing is lost, the same workouts go again later', async () => {
    hub.failNext('postWorkouts', { kind: 'refused', code: 'server_error', status: 500, retryAfterSeconds: null });
    expect(await sync()).toMatchObject({ kind: 'failed', problem: 'server_error' });
    expect(await state()).toMatchObject({ anchor: null, failures: 1 });
    expect(hub.stored.size).toBe(0);
    pass(1 * MIN);
    expect(synced(await sync()).counts.created).toBe(2);
    expect(hub.postedWorkouts()[1]).toEqual(hub.postedWorkouts()[0]);
  });

  it('on 429: never sooner than Retry-After, not even for "Sync now"', async () => {
    hub.failNext('postWorkouts', { kind: 'refused', code: 'rate_limited', status: 429, retryAfterSeconds: 600 });
    const until = new Date(Date.parse(NOW) + 10 * MIN).toISOString();
    expect(await sync()).toEqual({ kind: 'failed', problem: 'rate_limited', nextAttemptAt: until });
    expect(await state()).toMatchObject({ anchor: null, retryAfterUntil: until, notBefore: until });

    pass(9 * MIN + 59_000);
    const before = hub.calls.length;
    expect(await sync('manual')).toEqual({ kind: 'waiting', reason: 'retry_after', until });
    expect(await sync('background')).toEqual({ kind: 'waiting', reason: 'retry_after', until });
    expect(hub.calls.length).toBe(before);

    pass(1000);
    expect(synced(await sync('background')).counts.created).toBe(2);
    expect((await state()).retryAfterUntil).toBeNull();
  });

  it('on 429 from /me: the same rule, and the longer of Retry-After and the growing wait', async () => {
    hub.failNext('me', { kind: 'refused', code: 'rate_limited', status: 429, retryAfterSeconds: 20 });
    const outcome = await sync();
    // Retry-After is 20 seconds; the first wait is a minute. The automatic retry takes the longer.
    expect(outcome).toEqual({ kind: 'failed', problem: 'rate_limited', nextAttemptAt: new Date(Date.parse(NOW) + 1 * MIN).toISOString() });
    expect((await state()).retryAfterUntil).toBe(new Date(Date.parse(NOW) + 20_000).toISOString());
    pass(19_000);
    expect(await sync('manual')).toMatchObject({ kind: 'waiting', reason: 'retry_after' });
    pass(1_000);
    expect(synced(await sync('manual')).counts.created).toBe(2);
  });

  it('treats an absurd Retry-After as one day', async () => {
    hub.failNext('me', { kind: 'refused', code: 'rate_limited', status: 429, retryAfterSeconds: 99_999_999 });
    await sync();
    expect((await state()).retryAfterUntil).toBe(new Date(Date.parse(NOW) + DAY).toISOString());
  });

  it('on an answer it does not understand: keeps the anchor and waits', async () => {
    hub.failNext('postWorkouts', { kind: 'unexpected', status: 502, retryAfterSeconds: null });
    expect(await sync()).toMatchObject({ kind: 'failed', problem: 'unexpected' });
    expect((await state()).anchor).toBeNull();
  });

  it('when a later request fails: does not move the anchor, and does not resend what was answered', async () => {
    for (let i = 3; i <= 150; i++) health.add(healthWorkout(i, new Date(Date.parse(NOW) - 2 * DAY + i * 10 * MIN).toISOString(), 5));
    // First request (100) is answered; the second (50) fails.
    const original = hub.postWorkouts.bind(hub);
    let calls = 0;
    hub.postWorkouts = async (c, body) => {
      calls += 1;
      if (calls === 2) hub.failNext('postWorkouts', { kind: 'network' });
      return original(c, body);
    };
    expect(await sync()).toMatchObject({ kind: 'failed', problem: 'unreachable' });
    let saved = await state();
    expect(saved.anchor).toBeNull();
    expect(Object.keys(saved.settled)).toHaveLength(100);
    expect(hub.stored.size).toBe(100);

    pass(1 * MIN);
    const outcome = synced(await sync());
    expect(outcome.counts).toMatchObject({ sent: 50, created: 50, unchanged: 0 });
    expect(hub.postedWorkouts().map((b) => b.length)).toEqual([100, 50, 50]);
    saved = await state();
    expect(saved.anchor).toBe('150');
    expect(saved.settled).toEqual({});
    expect(hub.stored.size).toBe(150);
  });

  it('when Apple Health cannot be read: says so, changes nothing, no growing wait', async () => {
    health.failNextQuery = true;
    expect(await sync('background')).toEqual({ kind: 'failed', problem: 'health_unavailable', nextAttemptAt: null });
    expect(await state()).toMatchObject({ anchor: null, failures: 0, notBefore: null, problem: 'health_unavailable' });
    expect(hub.count('postWorkouts')).toBe(0);
    expect(synced(await sync('foreground')).counts.created).toBe(2);
    expect((await state()).problem).toBeNull();
  });

  it('when statistics cannot be read part way: sends nothing rather than a workout without its numbers', async () => {
    health.failStatisticsFor = uuidFor(2);
    expect(await sync()).toMatchObject({ kind: 'failed', problem: 'health_unavailable' });
    expect(hub.count('postWorkouts')).toBe(0);
    expect((await state()).anchor).toBeNull();
  });

  it('when the saved anchor is damaged: starts over as a first sync, and the Hub reports what it has as unchanged', async () => {
    await sync();
    stateStore.value = JSON.stringify({ ...(await state()), anchor: 'damaged' });
    pass(60 * MIN);
    const outcome = synced(await sync());
    expect(health.queries.map((q) => q.anchor)).toEqual([null, 'damaged', null]);
    expect(outcome.counts).toMatchObject({ sent: 2, created: 0, unchanged: 2 });
    expect((await state()).anchor).toBe('2');
  });

  it("when the app's own storage cannot be read: touches nothing", async () => {
    stateStore.failReads = true;
    expect(await sync()).toEqual({ kind: 'failed', problem: 'unexpected', nextAttemptAt: null });
    expect(hub.calls).toEqual([]);
    expect(stateStore.writes).toBe(0);
  });
});

describe('401: no longer connected', () => {
  it('stops, deletes the token and the address, and forgets the anchor', async () => {
    await connected({ anchor: '7' });
    health.add(healthWorkout(1, daysAgo(1), 30));
    hub.validToken = null; // someone pressed Disconnect on the Hub
    expect(await sync()).toEqual({ kind: 'no_longer_connected' });
    expect(secureStore.items.size).toBe(0);
    expect(await state()).toMatchObject({ anchor: null, healthAsked: false, profile: null, endedByHub: true });
    expect(hub.count('postWorkouts')).toBe(0);
    expect(health.queries).toEqual([]);
    // And it stays stopped.
    expect(await sync()).toEqual({ kind: 'not_connected' });
    expect(hub.calls.map((c) => c.route)).toEqual(['me']);
  });

  it('does the same when the 401 comes from the workouts route', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(1), 30));
    hub.failNext('postWorkouts', { kind: 'refused', code: 'unauthorized', status: 401, retryAfterSeconds: null });
    expect(await sync()).toEqual({ kind: 'no_longer_connected' });
    expect(secureStore.items.size).toBe(0);
  });
});

describe('paused by the gym', () => {
  it('does not post while /me says syncEnabled is false, and keeps token and anchor', async () => {
    await connected({ anchor: '0' });
    health.add(healthWorkout(1, daysAgo(1), 30));
    hub.syncEnabled = false;
    expect(await sync()).toEqual({ kind: 'paused' });
    expect(hub.count('postWorkouts')).toBe(0);
    expect(health.queries).toEqual([]);
    expect(secureStore.items.size).toBe(2);
    expect(await state()).toMatchObject({ anchor: '0', syncEnabled: false, failures: 0, notBefore: null });

    // No growing wait: the very next run tries again, and sends once the gym turns it back on.
    hub.syncEnabled = true;
    expect(synced(await sync('background')).counts.created).toBe(1);
    expect((await state()).syncEnabled).toBe(true);
  });

  it('keeps the queue when the workouts route answers sync_paused', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(1), 30));
    hub.failNext('postWorkouts', { kind: 'refused', code: 'sync_paused', status: 403, retryAfterSeconds: null });
    expect(await sync()).toEqual({ kind: 'paused' });
    expect(await state()).toMatchObject({ anchor: null, syncEnabled: false, failures: 0 });
    expect(secureStore.items.size).toBe(2);
    expect(synced(await sync()).counts.created).toBe(1);
  });
});

describe('items the Hub rejects', () => {
  it('counts a rejected item as done: the anchor moves and it is not sent again', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(2), 30));
    // More than 24 hours from start to end: the Hub answers too_long.
    health.add(healthWorkout(2, daysAgo(3), 25 * 60));
    const outcome = synced(await sync());
    expect(outcome.counts).toEqual({ sent: 2, created: 1, updated: 0, unchanged: 0, rejected: 1, deleted: 0 });
    expect(hub.stored.size).toBe(1);
    expect((await state()).anchor).toBe('2');

    pass(60 * MIN);
    expect(synced(await sync()).counts.sent).toBe(0);
    expect(hub.count('postWorkouts')).toBe(1);
  });

  it('does not resend a rejected item unchanged while the anchor is stuck, but does send it once it changes', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(3), 25 * 60)); // rejected: too_long
    for (let i = 2; i <= 120; i++) health.add(healthWorkout(i, new Date(Date.parse(NOW) - 2 * DAY + i * 10 * MIN).toISOString(), 5));
    const original = hub.postWorkouts.bind(hub);
    let calls = 0;
    hub.postWorkouts = async (c, body) => {
      calls += 1;
      if (calls === 2) hub.failNext('postWorkouts', { kind: 'refused', code: 'server_error', status: 500, retryAfterSeconds: null });
      return original(c, body);
    };
    await sync();
    expect((await state()).anchor).toBeNull();

    // The person trims the long workout on the phone; it is re-reported with the same id.
    health.rewrite(uuidFor(1), { endDate: new Date(Date.parse(daysAgo(3)) + 60 * MIN), activeDurationSeconds: 3600 });
    pass(1 * MIN);
    const outcome = synced(await sync());
    // The 20 that were never answered, plus the corrected one. The 99 already answered are not sent again.
    expect(ids(hub.postedWorkouts().at(-1)!).sort((a, b) => a - b)).toEqual([1, ...Array.from({ length: 20 }, (_, i) => i + 101)]);
    expect(outcome.counts).toMatchObject({ sent: 21, created: 21, rejected: 0 });
  });

  it('carries on with the rest of a batch when one item is rejected', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(5), 30));
    health.add(healthWorkout(2, daysAgo(4), 25 * 60));
    health.add(healthWorkout(3, daysAgo(1), 30));
    const outcome = synced(await sync());
    expect(outcome.counts).toMatchObject({ created: 2, rejected: 1 });
    expect([...hub.stored.keys()]).toEqual([uuidFor(1), uuidFor(3)]);
  });
});

describe('phone clock ahead of the Hub', () => {
  it('records how far ahead the phone is, from serverTime', async () => {
    await connected();
    clock.advance(12 * MIN); // the phone thinks it is 12 minutes later than the Hub does
    await sync();
    expect((await state()).clockAheadSeconds).toBe(720);
  });

  it('records zero when the clocks agree or the phone is behind', async () => {
    await connected();
    hubClock.advance(3 * MIN);
    await sync();
    expect((await state()).clockAheadSeconds).toBe(0);
  });

  it('holds back a workout the Hub would refuse as in the future, sends the rest, and sends it later', async () => {
    await connected();
    clock.advance(12 * MIN);
    const phoneNow = clock.now().getTime();
    health.add(healthWorkout(1, new Date(phoneNow - 3 * 60 * MIN).toISOString(), 30));
    // Ended one minute ago by the phone's clock: 11 minutes in the future by the Hub's.
    health.add(healthWorkout(2, new Date(phoneNow - 31 * MIN).toISOString(), 30));

    const first = synced(await sync());
    expect(first).toMatchObject({ counts: { sent: 1, created: 1, rejected: 0 }, heldBack: 1 });
    expect(ids(hub.postedWorkouts()[0]!)).toEqual([1]);
    let saved = await state();
    expect(saved.anchor).toBeNull(); // not moved: one workout is still waiting
    expect(saved.heldBack).toBe(1);
    expect(saved.failures).toBe(0);
    // It will try again when the Hub's clock is within 5 minutes of the workout's end: 6 minutes from now.
    expect(Date.parse(saved.notBefore!) - phoneNow).toBe(6 * MIN + 5_000);

    pass(3 * MIN);
    expect(await sync('background')).toMatchObject({ kind: 'waiting', reason: 'backoff' });

    pass(3 * MIN + 5_000);
    const second = synced(await sync('background'));
    // Only the held workout goes; the one already answered is not sent again.
    expect(ids(hub.postedWorkouts()[1]!)).toEqual([2]);
    expect(second).toMatchObject({ counts: { sent: 1, created: 1, rejected: 0 }, heldBack: 0 });
    saved = await state();
    expect(saved.anchor).toBe('2');
    expect(saved.settled).toEqual({});
    expect(saved.notBefore).toBeNull();
    expect(hub.stored.size).toBe(2);
  });

  it('does not hold back a workout the Hub accepts (up to 5 minutes ahead)', async () => {
    await connected();
    clock.advance(4 * MIN);
    health.add(healthWorkout(1, new Date(clock.now().getTime() - 30 * MIN).toISOString(), 30)); // ends "now" on the phone
    const outcome = synced(await sync());
    expect(outcome).toMatchObject({ counts: { created: 1 }, heldBack: 0 });
  });

  it('does not wait forever for a workout dated far in the future: it is sent, refused and done', async () => {
    await connected();
    health.add(healthWorkout(1, new Date(Date.parse(NOW) + 3 * DAY).toISOString(), 30));
    health.add(healthWorkout(2, daysAgo(1), 30));
    const outcome = synced(await sync());
    expect(outcome).toMatchObject({ counts: { sent: 2, created: 1, rejected: 1 }, heldBack: 0 });
    expect((await state()).anchor).toBe('2');
  });
});

describe('one operation at a time', () => {
  let app: TeamworkSync;
  beforeEach(() => {
    app = createTeamworkSync(deps);
  });

  it('answers two sync requests made together with one run', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(1), 30));
    const [a, b] = await Promise.all([app.sync('foreground'), app.sync('background')]);
    expect(a).toBe(b);
    expect(hub.count('me')).toBe(1);
    expect(hub.count('postWorkouts')).toBe(1);
  });

  it('runs "Sync now" after an automatic try that only said "too soon"', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(1), 30));
    hub.failNext('me', { kind: 'network' });
    await app.sync('foreground');
    const [automatic, manual] = await Promise.all([app.sync('background'), app.sync('manual')]);
    expect(automatic).toMatchObject({ kind: 'waiting' });
    expect(manual).toMatchObject({ kind: 'synced' });
  });

  it('tells listeners after each operation, and stops after unsubscribing', async () => {
    await connected();
    let told = 0;
    const stop = app.subscribe(() => {
      told += 1;
    });
    await app.sync('manual');
    await Promise.resolve();
    expect(told).toBeGreaterThanOrEqual(1);
    stop();
    const before = told;
    await app.sync('manual');
    await Promise.resolve();
    expect(told).toBe(before);
  });

  it('shows the screen what it needs: connected or not, and the saved state', async () => {
    expect(await app.view()).toMatchObject({ connected: false });
    await connected();
    health.add(healthWorkout(1, daysAgo(1), 30));
    await app.sync('manual');
    const view = await app.view();
    expect(view.connected).toBe(true);
    expect(view.state.lastSuccessCounts?.sent).toBe(1);
    expect(JSON.stringify(view)).not.toContain(hub.validToken!);
  });
});

describe('what is saved in ordinary storage', () => {
  it('never contains the token, the Hub address or a workout value', async () => {
    await connected();
    health.add(healthWorkout(1, daysAgo(1), 30), { avgHeartRateBpm: 147, maxHeartRateBpm: 183, activeEnergyKcal: 412, distanceMeters: 5123 });
    hub.loseNextAnswer(); // leaves "settled" filled in
    await sync();
    for (const text of [stateStore.value!]) {
      expect(text).not.toContain(hub.validToken!);
      expect(text).not.toContain('hub.example');
      for (const value of ['147', '183', '412', '5123']) expect(text).not.toContain(value);
    }
    pass(2 * MIN);
    await sync();
    expect(stateStore.value!).not.toContain('5123');
  });
});
