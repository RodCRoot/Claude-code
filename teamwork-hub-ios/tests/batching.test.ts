import { describe, expect, it } from 'vitest';
import { BODY_BYTE_BUDGET, buildRequests, MAX_BODY_BYTES, MAX_ITEMS_PER_REQUEST, sortOldestFirst, utf8Length } from '../src/core/batching';
import type { HubWorkout } from '../src/core/hubClient';

function workout(n: number, more: Partial<HubWorkout> = {}): HubWorkout {
  const start = Date.parse('2026-11-20T12:00:00Z') + n * 3_600_000;
  return {
    externalId: `id-${String(n).padStart(5, '0')}`,
    activityType: 'running',
    startedAt: new Date(start).toISOString(),
    endedAt: new Date(start + 1_800_000).toISOString(),
    durationSeconds: 1800,
    avgHeartRate: null,
    maxHeartRate: null,
    activeEnergyKcal: null,
    distanceMeters: null,
    sourceName: null,
    ...more,
  };
}
const many = (count: number) => Array.from({ length: count }, (_, i) => workout(i));
const ids = (count: number) => Array.from({ length: count }, (_, i) => `gone-${i}`);

describe('batching', () => {
  it('sends nothing when there is nothing to send', () => {
    expect(buildRequests([], [])).toEqual([]);
  });

  it('puts up to 100 workouts in one request', () => {
    const requests = buildRequests(many(100), []);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.workouts).toHaveLength(100);
    expect(requests[0]).not.toHaveProperty('deleted');
  });

  it('never puts more than 100 workouts in a request, and keeps their order', () => {
    const workouts = many(250);
    const requests = buildRequests(workouts, []);
    expect(requests.map((r) => r.workouts!.length)).toEqual([100, 100, 50]);
    expect(requests.flatMap((r) => r.workouts!)).toEqual(workouts);
    for (const r of requests) expect(r.workouts!.length).toBeLessThanOrEqual(MAX_ITEMS_PER_REQUEST);
  });

  it('never puts more than 100 deleted ids in a request', () => {
    const requests = buildRequests([], ids(230));
    expect(requests.map((r) => r.deleted!.length)).toEqual([100, 100, 30]);
    expect(requests.flatMap((r) => r.deleted!)).toEqual(ids(230));
    for (const r of requests) expect(r).not.toHaveProperty('workouts');
  });

  it('sends deleted ids along with workouts, each list within its own limit', () => {
    const requests = buildRequests(many(120), ids(5));
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ deleted: ids(5) });
    expect(requests[0]!.workouts).toHaveLength(100);
    expect(requests[1]!.workouts).toHaveLength(20);
    expect(requests[1]).not.toHaveProperty('deleted');
  });

  it('keeps every body under the Hub limit even with the longest names and 100 deleted ids', () => {
    const longest = Array.from({ length: 300 }, (_, i) => workout(i, { activityType: 'x'.repeat(60), sourceName: '😀'.repeat(40), externalId: `${'e'.repeat(120)}${String(i).padStart(8, '0')}` }));
    const longIds = Array.from({ length: 300 }, (_, i) => `${'d'.repeat(120)}${String(i).padStart(8, '0')}`);
    const requests = buildRequests(longest, longIds);
    for (const r of requests) {
      expect(utf8Length(JSON.stringify(r))).toBeLessThan(MAX_BODY_BYTES);
      expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBe(utf8Length(JSON.stringify(r)));
    }
    expect(requests.flatMap((r) => r.workouts ?? [])).toEqual(longest);
    expect(requests.flatMap((r) => r.deleted ?? [])).toEqual(longIds);
    expect(BODY_BYTE_BUDGET).toBeLessThan(MAX_BODY_BYTES);
  });

  it('splits by size when items are unusually large', () => {
    // Not something the mapper produces; the splitter must still hold the line.
    const huge = Array.from({ length: 50 }, (_, i) => workout(i, { sourceName: 'n'.repeat(10_000) }));
    const requests = buildRequests(huge, []);
    expect(requests.length).toBeGreaterThan(1);
    for (const r of requests) expect(utf8Length(JSON.stringify(r))).toBeLessThan(MAX_BODY_BYTES);
    expect(requests.flatMap((r) => r.workouts!)).toEqual(huge);
  });

  it('sorts oldest first by start, then by id', () => {
    const a = workout(3);
    const b = workout(1);
    const c = workout(2);
    const sameStartAsB = { ...workout(1), externalId: 'id-00000' };
    expect(sortOldestFirst([a, b, c, sameStartAsB]).map((w) => w.externalId)).toEqual(['id-00000', 'id-00001', 'id-00002', 'id-00003']);
    expect([a, b, c].map((w) => w.externalId)).toEqual(['id-00003', 'id-00001', 'id-00002']);
  });

  it('counts UTF-8 bytes like the platform does', () => {
    for (const text of ['', 'abc', 'é', '€', '😀', 'Ava’s ⌚ 😀 run']) expect(utf8Length(text)).toBe(Buffer.byteLength(text, 'utf8'));
  });
});
