import { describe, expect, it } from 'vitest';
import { createHubClient, parseRetryAfter, type FetchLike } from '../src/core/hubClient';

type Call = { url: string; init: Parameters<FetchLike>[1] };

function fakeFetch(answer: { status: number; body?: unknown; text?: string; headers?: Record<string, string> } | (() => Promise<never>)) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    if (typeof answer === 'function') return answer();
    const headers = new Map(Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: answer.status,
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      text: async () => answer.text ?? (answer.body === undefined ? '' : JSON.stringify(answer.body)),
    };
  };
  return { fetch, calls };
}

const connection = { hub: 'https://hub.example', token: 'T'.repeat(43) };
const pairBody = { token: 'T'.repeat(43), connectionId: '11111111-1111-4111-8111-111111111111', athleteFirstName: 'Ava', organizationName: 'Sample Gym', provider: 'apple_health' };
const meBody = {
  athleteFirstName: 'Ava',
  organizationName: 'Sample Gym',
  provider: 'apple_health',
  deviceLabel: 'iPhone',
  syncEnabled: true,
  lastSyncAt: null,
  newestWorkoutEndedAt: null,
  newestWorkoutReceivedAt: null,
  serverTime: '2026-12-15T02:05:11.000Z',
};
const workoutsBody = {
  results: [
    { index: 0, externalId: 'a', status: 'created' },
    { index: 1, externalId: 'b', status: 'rejected', error: 'invalid_heart_rate' },
  ],
  deleted: [{ index: 0, externalId: 'c', status: 'deleted' }],
  counts: { created: 1, updated: 0, unchanged: 0, rejected: 1, deleted: 1 },
  serverTime: '2026-12-15T02:05:11.000Z',
};

describe('the four routes', () => {
  it('pairs with POST /api/devices/pair, a JSON body and no token', async () => {
    const { fetch, calls } = fakeFetch({ status: 201, body: pairBody });
    const result = await createHubClient({ fetch }).pair('https://hub.example', { code: 'ABCD-EFGH', deviceLabel: 'iPhone' });
    expect(result).toEqual({ ok: true, value: pairBody });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://hub.example/api/devices/pair');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/json' });
    expect(JSON.parse(calls[0]!.init.body!)).toEqual({ code: 'ABCD-EFGH', deviceLabel: 'iPhone' });
  });

  it('asks GET /api/devices/me with the bearer token and no body', async () => {
    const { fetch, calls } = fakeFetch({ status: 200, body: meBody });
    const result = await createHubClient({ fetch }).me(connection);
    expect(result).toEqual({ ok: true, value: meBody });
    expect(calls[0]!.url).toBe('https://hub.example/api/devices/me');
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.headers).toEqual({ Accept: 'application/json', Authorization: `Bearer ${'T'.repeat(43)}` });
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it('posts workouts to POST /api/devices/workouts with the token', async () => {
    const { fetch, calls } = fakeFetch({ status: 200, body: workoutsBody });
    const body = { workouts: [], deleted: ['c'] };
    const result = await createHubClient({ fetch }).postWorkouts(connection, body);
    expect(result).toEqual({ ok: true, value: workoutsBody });
    expect(calls[0]!.url).toBe('https://hub.example/api/devices/workouts');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers).toEqual({ Accept: 'application/json', Authorization: `Bearer ${'T'.repeat(43)}`, 'Content-Type': 'application/json' });
    expect(JSON.parse(calls[0]!.init.body!)).toEqual(body);
  });

  it('unpairs with POST /api/devices/unpair and no body', async () => {
    const { fetch, calls } = fakeFetch({ status: 200, body: { ok: true } });
    expect(await createHubClient({ fetch }).unpair(connection)).toEqual({ ok: true, value: { ok: true } });
    expect(calls[0]!.url).toBe('https://hub.example/api/devices/unpair');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.body).toBeUndefined();
    expect(calls[0]!.init.headers).not.toHaveProperty('Content-Type');
  });

  it('ignores fields it does not know in an answer', async () => {
    const { fetch } = fakeFetch({ status: 200, body: { ...meBody, somethingNew: 1 } });
    expect(await createHubClient({ fetch }).me(connection)).toEqual({ ok: true, value: meBody });
  });
});

describe('errors', () => {
  it('switches on the error code, with the status and Retry-After alongside', async () => {
    const cases: [number, string][] = [
      [400, 'invalid_json'],
      [400, 'invalid_request'],
      [400, 'invalid_code'],
      [401, 'unauthorized'],
      [403, 'not_enabled'],
      [403, 'sync_paused'],
      [409, 'too_many_devices'],
      [413, 'body_too_large'],
      [413, 'too_many_items'],
      [429, 'rate_limited'],
      [500, 'server_error'],
    ];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch({ status, body: { error: code }, headers: code === 'rate_limited' ? { 'Retry-After': '600' } : {} });
      const result = await createHubClient({ fetch }).postWorkouts(connection, { workouts: [] });
      expect(result).toEqual({ ok: false, failure: { kind: 'refused', code, status, retryAfterSeconds: code === 'rate_limited' ? 600 : null } });
    }
  });

  it('follows the code, not the status, when they disagree', async () => {
    const { fetch } = fakeFetch({ status: 403, body: { error: 'sync_paused' } });
    expect(await createHubClient({ fetch }).me(connection)).toMatchObject({ ok: false, failure: { kind: 'refused', code: 'sync_paused' } });
  });

  it('does not take a 401 without the Hub code for "unauthorized" (a proxy, a password gate)', async () => {
    for (const answer of [{ status: 401, text: '<html>Sign in</html>' }, { status: 401, body: { error: 'something_else' } }, { status: 401 }]) {
      const { fetch } = fakeFetch(answer);
      expect(await createHubClient({ fetch }).me(connection)).toEqual({ ok: false, failure: { kind: 'unexpected', status: 401, retryAfterSeconds: null } });
    }
  });

  it('reports an answer it does not understand as unexpected', async () => {
    const odd: { status: number; body?: unknown; text?: string; headers?: Record<string, string> }[] = [
      { status: 502, text: '<html>Bad gateway</html>' },
      { status: 503, text: 'busy', headers: { 'retry-after': '30' } },
      { status: 405 },
      { status: 200, text: 'not json' },
      { status: 200, body: { ...meBody, syncEnabled: 'yes' } },
      { status: 200, body: { ...meBody, serverTime: 'tomorrow' } },
      { status: 200, body: [] },
      { status: 201, body: meBody },
    ];
    for (const answer of odd) {
      const { fetch } = fakeFetch(answer);
      const result = await createHubClient({ fetch }).me(connection);
      expect(result).toEqual({ ok: false, failure: { kind: 'unexpected', status: answer.status, retryAfterSeconds: answer.headers ? 30 : null } });
    }
  });

  it('refuses a workouts answer in the wrong shape', async () => {
    for (const body of [
      { ...workoutsBody, results: 'none' },
      { ...workoutsBody, results: [{ index: 0, externalId: 'a', status: 'accepted' }] },
      { ...workoutsBody, results: [{ index: -1, externalId: 'a', status: 'created' }] },
      { ...workoutsBody, deleted: [{ index: 0, externalId: 'c', status: 'gone' }] },
      { ...workoutsBody, counts: { created: 1 } },
      { results: [], deleted: [] },
    ]) {
      const { fetch } = fakeFetch({ status: 200, body });
      expect(await createHubClient({ fetch }).postWorkouts(connection, { workouts: [] })).toMatchObject({ ok: false, failure: { kind: 'unexpected' } });
    }
  });

  it('refuses a pairing answer without a token', async () => {
    const { fetch } = fakeFetch({ status: 201, body: { ...pairBody, token: '' } });
    expect(await createHubClient({ fetch }).pair('https://hub.example', { code: 'ABCD-EFGH', deviceLabel: 'iPhone' })).toMatchObject({ ok: false, failure: { kind: 'unexpected' } });
  });

  it('reports no answer as a network failure and never throws', async () => {
    const { fetch } = fakeFetch(async () => {
      throw new Error(`could not send Bearer ${connection.token}`);
    });
    const result = await createHubClient({ fetch }).me(connection);
    expect(result).toEqual({ ok: false, failure: { kind: 'network' } });
    // Whatever the network layer said, nothing of the request comes back in the failure.
    expect(JSON.stringify(result)).not.toContain(connection.token);
  });

  it('gives up after the timeout', async () => {
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const started = Date.now();
    const result = await createHubClient({ fetch, timeoutMs: 30 }).me(connection);
    expect(result).toEqual({ ok: false, failure: { kind: 'network' } });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('reads Retry-After as seconds or as a date', () => {
    const now = new Date('2026-12-15T02:00:00Z');
    expect(parseRetryAfter('600', now)).toBe(600);
    expect(parseRetryAfter(' 60 ', now)).toBe(60);
    expect(parseRetryAfter('0', now)).toBe(0);
    expect(parseRetryAfter('Tue, 15 Dec 2026 02:01:30 GMT', now)).toBe(90);
    expect(parseRetryAfter('Tue, 15 Dec 2026 01:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter('-5', now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });
});
