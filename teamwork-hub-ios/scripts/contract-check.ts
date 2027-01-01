/**
 * Contract check: the app's real Hub client and real sync logic, run in Node against a real,
 * locally running Teamwork Hub. Only the Health store is a stand-in (synthetic workouts), and
 * the Keychain and the state file are kept in memory.
 *
 *   npm run contract -- --hub http://localhost:3173 --hub-dir ../teamwork-hub
 *
 * With --hub-dir the script drives the Hub's web pages itself (through scripts/hub-browser.mjs)
 * to make pairing codes, flip the gym's switch and disconnect a phone. Without a browser, pass
 * a pairing link copied from the Hub's Watch page instead; the steps that need the web pages
 * are then skipped and reported as skipped:
 *
 *   npm run contract -- --link "teamworkhub://pair?code=...&hub=http%3A%2F%2Flocalhost%3A3173"
 *
 * Nothing secret is printed: no token, no pairing code, no request body. See the README for how
 * to start a local Hub first. Never point this at a Hub with real families in it: it pairs a
 * phone for a demo athlete and sends made-up workouts.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTeamworkSync } from '../src/core/app';
import { KEY_TOKEN, loadConnection } from '../src/core/credentials';
import { createHubClient, type FetchLike, type WorkoutsRequest } from '../src/core/hubClient';
import { CODE_ALPHABET, parsePairingLink, type HubAddress } from '../src/core/pairingLink';
import type { HealthWorkout, WorkoutStatistics } from '../src/core/ports';
import type { SyncOutcome } from '../src/core/syncEngine';
import { loadStateOrInitial } from '../src/core/syncState';
import { statusLines } from '../src/core/wording';
import { FakeHealthSource, healthWorkout, MemorySecureStore, MemoryStateStore } from '../tests/support/fakes';

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? undefined : argv[at + 1];
};
const hubOption = option('hub') ?? 'http://localhost:3173';
const hubDir = option('hub-dir');
const linkOption = option('link');
const here = dirname(fileURLToPath(import.meta.url));

if (!hubDir && !linkOption) {
  process.stderr.write('Give --hub-dir <path to teamwork-hub> (to drive the Hub pages) or --link "<pairing link>".\n');
  process.exit(2);
}

/** Run one web-page step in the Hub's browser helper. Its answer may hold a pairing code, so it is never printed. */
function browser(...command: string[]): Record<string, unknown> {
  if (!hubDir) throw new Error('no --hub-dir');
  const out = execFileSync('node', [join(here, 'hub-browser.mjs'), ...command, '--hub', hubOption, '--hub-dir', hubDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(out.trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

type Result = 'pass' | 'FAIL' | 'skip';
const results: { result: Result; name: string; detail: string }[] = [];
function record(result: Result, name: string, detail = ''): void {
  results.push({ result, name, detail });
  process.stdout.write(`${result === 'pass' ? 'pass' : result === 'skip' ? 'skip' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}\n`);
}
/** Compare by JSON so the report can show both sides. Never called with a token, a code or a body. */
function expectEqual(name: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  record(a === e ? 'pass' : 'FAIL', name, a === e ? '' : `expected ${e}, got ${a}`);
  return a === e;
}
function expectTrue(name: string, condition: boolean, detail = ''): boolean {
  record(condition ? 'pass' : 'FAIL', name, condition ? '' : detail);
  return condition;
}
const section = (title: string) => process.stdout.write(`\n${title}\n`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// The app, wired the way the phone wires it, except for the three stand-ins
// ---------------------------------------------------------------------------

/** Every request the app makes, kept in memory so the checks can look at what really went out. */
interface Sent {
  method: string;
  path: string;
  status: number | null;
  workouts: WorkoutsRequest | null;
  hadAuthorization: boolean;
}
const sent: Sent[] = [];
let loseNextWorkoutsAnswer = false;

const recordingFetch: FetchLike = async (url, init) => {
  const path = url.replace(/^https?:\/\/[^/]+/, '');
  const entry: Sent = {
    method: init.method,
    path,
    status: null,
    workouts: path === '/api/devices/workouts' && init.body ? (JSON.parse(init.body) as WorkoutsRequest) : null,
    hadAuthorization: 'Authorization' in init.headers,
  };
  sent.push(entry);
  const response = await fetch(url, init);
  entry.status = response.status;
  if (loseNextWorkoutsAnswer && path === '/api/devices/workouts') {
    // The Hub has received and stored the request; the phone never sees the answer.
    loseNextWorkoutsAnswer = false;
    await response.text();
    throw new Error('answer lost on the way back');
  }
  return response;
};

let clockAheadMs = 0;
const clock = { now: () => new Date(Date.now() + clockAheadMs) };
const health = new FakeHealthSource();
const secureStore = new MemorySecureStore();
const stateStore = new MemoryStateStore();
const hubClient = createHubClient({ fetch: recordingFetch });
const app = createTeamworkSync({ clock, secureStore, stateStore, hub: hubClient, health });

const state = () => loadStateOrInitial(stateStore);
const postsSince = (mark: number) => sent.slice(mark).filter((s) => s.path === '/api/devices/workouts');
const kind = (outcome: SyncOutcome) => outcome.kind;
const counts = (outcome: SyncOutcome) => (outcome.kind === 'synced' ? outcome.counts : null);

// Synthetic workouts. Ids are unique to this run, so an earlier run that stopped half way cannot confuse this one.
const run = Array.from({ length: 8 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
const id = (n: number) => `${run}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const onHub = new Set<string>();
function add(n: number, start: string, minutes: number, more: Partial<HealthWorkout> = {}, statistics: Partial<WorkoutStatistics> = {}): string {
  health.add(healthWorkout(n, start, minutes, { uuid: id(n), ...more }), statistics);
  return id(n);
}
const ascending = (times: string[]) => times.every((t, i) => i === 0 || Date.parse(times[i - 1]!) <= Date.parse(t));
const randomCode = () => {
  const pick = () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return `${pick()}${pick()}${pick()}${pick()}-${pick()}${pick()}${pick()}${pick()}`;
};

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

const LABEL = `Contract check ${run}`;

async function getLink(): Promise<string> {
  if (linkOption) return linkOption;
  const answer = browser('code');
  if (typeof answer.link !== 'string') throw new Error('The Hub page did not show a pairing link.');
  return answer.link;
}

async function pairFromLink(link: string): Promise<HubAddress | null> {
  const strict = parsePairingLink(link, { allowInsecureLocalhost: false });
  const debug = parsePairingLink(link, { allowInsecureLocalhost: true });
  if (!debug.ok) {
    record('FAIL', 'the app can read the pairing link the Hub page shows', `reason: ${debug.reason}`);
    return null;
  }
  record('pass', 'the app can read the pairing link the Hub page shows');
  if (debug.hub.origin.startsWith('http://')) {
    expectEqual('a release build refuses that link, because this local Hub is not https', strict.ok ? 'accepted' : strict.reason, 'hub_not_https');
  } else {
    expectTrue('a release build accepts that link (the Hub is https)', strict.ok);
  }
  expectEqual('the link points at the Hub under test', debug.hub.origin, hubOption);

  const outcome = await app.pair({ hub: debug.hub, codeDisplay: debug.codeDisplay, deviceLabel: LABEL });
  if (outcome.kind !== 'paired') {
    record('FAIL', 'POST /api/devices/pair: the code is accepted (201)', `refused: ${outcome.reason}`);
    return null;
  }
  record('pass', 'POST /api/devices/pair: the code is accepted (201)');
  expectTrue('pair answer names the athlete and the gym', outcome.athleteFirstName.length > 0 && outcome.organizationName.length > 0);
  const token = secureStore.items.get(KEY_TOKEN) ?? '';
  expectTrue('the token has the documented shape (43 characters) and is in the Keychain stand-in only', /^[A-Za-z0-9_-]{43}$/.test(token) && !(stateStore.value ?? '').includes(token));
  expectTrue('the pair request carried no Authorization header', sent.filter((s) => s.path === '/api/devices/pair').every((s) => !s.hadAuthorization));

  const again = await hubClient.pair(debug.hub.origin, { code: debug.codeDisplay, deviceLabel: LABEL });
  expectEqual('the same code a second time is refused as invalid_code (single use)', again.ok ? 'accepted' : again.failure, { kind: 'refused', code: 'invalid_code', status: 400, retryAfterSeconds: null });
  return debug.hub;
}

async function main(): Promise<void> {
  process.stdout.write(`Contract check against ${hubOption}\n`);
  await app.startUp();

  section('Before pairing');
  const stranger = await hubClient.me({ hub: hubOption, token: 'A'.repeat(43) });
  expectEqual('GET /api/devices/me with a made-up token is refused as unauthorized (401)', stranger.ok ? 'accepted' : stranger.failure, { kind: 'refused', code: 'unauthorized', status: 401, retryAfterSeconds: null });
  const wrong = await hubClient.pair(hubOption, { code: randomCode(), deviceLabel: LABEL });
  expectEqual('POST /api/devices/pair with a wrong code is refused as invalid_code (400)', wrong.ok ? 'accepted' : wrong.failure, { kind: 'refused', code: 'invalid_code', status: 400, retryAfterSeconds: null });
  expectEqual('sync without a connection does nothing', kind(await app.sync('manual')), 'not_connected');

  section('Pairing');
  const hub = await pairFromLink(await getLink());
  if (!hub) throw new Error('Pairing failed; the rest cannot run.');

  try {
    section('Health permission comes first');
    expectEqual('sync before the Health question has been asked reads nothing', kind(await app.sync('manual')), 'needs_health_permission');
    expectEqual('...and the Health store was not queried', health.queries.length, 0);
    await app.healthPermissionAsked();

    section('First sync');
    add(1, ago(25 * DAY), 30, { activityTypeCode: 37 }, { avgHeartRateBpm: 151.6, maxHeartRateBpm: 183.2, activeEnergyKcal: 312.4, distanceMeters: 5012.7 });
    add(2, ago(10 * DAY), 45, { activityTypeCode: 50, totalEnergyKcal: 0 }, { avgHeartRateBpm: 118, maxHeartRateBpm: 149 });
    add(3, ago(3 * DAY), 40, { activityTypeCode: 46 }, { distanceMeters: 1500 });
    add(4, ago(2 * DAY), 50, { activityTypeCode: 18 });
    add(5, ago(1 * DAY), 20, { endDate: null });
    add(6, ago(40 * DAY), 30);
    let mark = sent.length;
    let outcome = await app.sync('manual');
    expectEqual('first sync: 4 of the 6 workouts are sent and created (one has no end, one is older than 30 days)', counts(outcome), { sent: 4, created: 4, updated: 0, unchanged: 0, rejected: 0, deleted: 0 });
    [1, 2, 3, 4].forEach((n) => onHub.add(id(n)));
    let posts = postsSince(mark);
    const first = posts[0]?.workouts?.workouts ?? [];
    expectEqual('...in one request', posts.length, 1);
    expectTrue('...oldest first', ascending(first.map((w) => w.startedAt)) && first[0]?.externalId === id(1));
    expectEqual('...units and rounding: whole beats per minute, kilocalories and metres', [first[0]?.avgHeartRate, first[0]?.maxHeartRate, first[0]?.activeEnergyKcal, first[0]?.distanceMeters, first[0]?.durationSeconds], [152, 183, 312, 5013, 1800]);
    expectEqual('...unknown values are null, never 0', [first[1]?.activeEnergyKcal, first[1]?.distanceMeters, first[3]?.avgHeartRate], [null, null, null]);
    expectEqual('...activity types: contract names where there is one, HealthKit\'s own name otherwise', first.map((w) => w.activityType), ['running', 'strength_training', 'swimming', 'fencing']);
    expectTrue('...times are ISO 8601 in UTC', first.every((w) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(w.startedAt) && /Z$/.test(w.endedAt)));
    expectEqual('...the source is a product name, not a person\'s device name', first[0]?.sourceName, 'Apple Watch');
    const connection = await loadConnection(secureStore);
    const me = connection ? await hubClient.me(connection) : null;
    expectTrue('GET /api/devices/me afterwards: sync is enabled, the label is the one sent, and a sync is recorded', !!me?.ok && me.value.syncEnabled && me.value.deviceLabel === LABEL && me.value.lastSyncAt !== null);
    // The Hub reports the newest workout from any of the athlete's phones, so it can be newer than ours.
    expectTrue('...and newestWorkoutEndedAt is not older than the newest workout sent', !!me?.ok && me.value.newestWorkoutEndedAt !== null && Date.parse(me.value.newestWorkoutEndedAt) >= Date.parse(first[3]?.endedAt ?? ''));
    expectTrue('the anchor moved only after the Hub answered 200', (await state()).anchor !== null);

    section('Incremental sync');
    mark = sent.length;
    expectEqual('nothing new: nothing is sent', counts(await app.sync('manual'))?.sent, 0);
    expectEqual('...and no workouts request is made', postsSince(mark).length, 0);
    add(7, ago(2 * HOUR), 20, {}, { avgHeartRateBpm: 140, maxHeartRateBpm: 171 });
    mark = sent.length;
    expectEqual('one new workout: only that one is sent and created', counts(await app.sync('manual')), { sent: 1, created: 1, updated: 0, unchanged: 0, rejected: 0, deleted: 0 });
    onHub.add(id(7));
    expectEqual('...the request holds that workout alone', postsSince(mark)[0]?.workouts?.workouts?.map((w) => w.externalId), [id(7)]);

    section('A changed workout');
    health.rewrite(id(7), { endDate: new Date(Date.now() - 2 * HOUR + 25 * MIN), activeDurationSeconds: 25 * 60 });
    expectEqual('same id, new values: the Hub answers updated', counts(await app.sync('manual')), { sent: 1, created: 0, updated: 1, unchanged: 0, rejected: 0, deleted: 0 });

    section('A deletion');
    health.remove(id(3));
    mark = sent.length;
    expectEqual('a workout deleted on the phone: the Hub answers deleted', counts(await app.sync('manual')), { sent: 0, created: 0, updated: 0, unchanged: 0, rejected: 0, deleted: 1 });
    onHub.delete(id(3));
    expectEqual('...the request carried the id under "deleted" and no workouts', postsSince(mark)[0]?.workouts, { deleted: [id(3)] });

    section('A lost answer, then a resend');
    add(8, ago(90 * MIN), 30);
    const anchorBefore = (await state()).anchor;
    loseNextWorkoutsAnswer = true;
    outcome = await app.sync('manual');
    expectEqual('the answer is lost: the sync reports "cannot reach the Hub"', outcome.kind === 'failed' ? outcome.problem : outcome.kind, 'unreachable');
    onHub.add(id(8));
    const wait = outcome.kind === 'failed' && outcome.nextAttemptAt ? Date.parse(outcome.nextAttemptAt) - Date.now() : 0;
    expectTrue('...the next automatic try is one minute away', wait > 50_000 && wait <= 60_000, `wait was ${wait} ms`);
    expectEqual('...the anchor did not move', (await state()).anchor, anchorBefore);
    expectEqual('...an automatic try before then waits', kind(await app.sync('foreground')), 'waiting');
    expectEqual('"Sync now" resends the same workout, and the Hub answers unchanged (no duplicate)', counts(await app.sync('manual')), { sent: 1, created: 0, updated: 0, unchanged: 1, rejected: 0, deleted: 0 });

    section('An item the Hub rejects');
    add(9, ago(5 * HOUR), 10, { activeDurationSeconds: 10 * 60 + 600 });
    expectEqual('active time longer than the workout itself: the Hub rejects that item, the request is still 200', counts(await app.sync('manual')), { sent: 1, created: 0, updated: 0, unchanged: 0, rejected: 1, deleted: 0 });
    mark = sent.length;
    expectEqual('...and it is not sent again unchanged', [counts(await app.sync('manual'))?.sent, postsSince(mark).length], [0, 0]);

    section('More than 100 workouts');
    for (let i = 0; i < 120; i++) add(100 + i, ago(6 * HOUR + (i + 1) * 3 * HOUR), 10);
    mark = sent.length;
    expectEqual('120 new workouts are all created', counts(await app.sync('manual')), { sent: 120, created: 120, updated: 0, unchanged: 0, rejected: 0, deleted: 0 });
    for (let i = 0; i < 120; i++) onHub.add(id(100 + i));
    posts = postsSince(mark);
    expectEqual('...in requests of 100 and 20', posts.map((p) => p.workouts?.workouts?.length), [100, 20]);
    expectTrue('...oldest first across both requests', ascending(posts.flatMap((p) => p.workouts?.workouts?.map((w) => w.startedAt) ?? [])));

    section('Phone clock ahead of the Hub');
    clockAheadMs = 6 * MIN;
    // By the phone's clock this workout ended 35 seconds ago. By the Hub's clock it ends 5 minutes 25 seconds from now.
    add(10, new Date(Date.now() + clockAheadMs - 35_000 - 15 * MIN).toISOString(), 15);
    mark = sent.length;
    outcome = await app.sync('manual');
    expectEqual('a workout the Hub would refuse as "in the future" is held back, not sent', outcome.kind === 'synced' ? [outcome.counts.sent, outcome.heldBack, postsSince(mark).length] : outcome.kind, [0, 1, 0]);
    const ahead = (await state()).clockAheadSeconds;
    expectTrue('the app measures the clock difference from serverTime (about 6 minutes)', ahead >= 355 && ahead <= 365, `measured ${ahead} s`);
    expectEqual('...and the screen says so', statusLines(await state(), (t) => t).filter((l) => l.id === 'clock' || l.id === 'held').map((l) => l.id), ['clock', 'held']);
    const until = Date.parse((await state()).notBefore ?? '') - clock.now().getTime();
    expectTrue('...it plans to try again within a minute', until > 0 && until < 60_000, `planned wait ${until} ms`);
    await sleep(Math.max(until, 0) + 1500);
    expectEqual('once the Hub\'s clock has caught up, the held workout is sent and created', counts(await app.sync('foreground')), { sent: 1, created: 1, updated: 0, unchanged: 0, rejected: 0, deleted: 0 });
    onHub.add(id(10));
    clockAheadMs = 0;

    section('Paused by the gym');
    if (hubDir) {
      browser('switch', 'off');
      try {
        add(11, ago(30 * MIN), 15);
        mark = sent.length;
        expectEqual('the gym turns connecting off: the sync reports paused', kind(await app.sync('manual')), 'paused');
        expectEqual('...nothing is posted, and the token and the queue are kept', [postsSince(mark).length, (await app.view()).connected, (await state()).syncEnabled], [0, true, false]);
        const direct = connection ? await hubClient.postWorkouts(connection, { workouts: [] }) : null;
        expectEqual('POST /api/devices/workouts while off is refused as sync_paused (403)', direct && !direct.ok ? direct.failure : 'accepted', { kind: 'refused', code: 'sync_paused', status: 403, retryAfterSeconds: null });
      } finally {
        browser('switch', 'on');
      }
      expectEqual('the gym turns it back on: the waiting workout is sent', counts(await app.sync('manual')), { sent: 1, created: 1, updated: 0, unchanged: 0, rejected: 0, deleted: 0 });
      onHub.add(id(11));
    } else {
      record('skip', 'paused by the gym', 'needs --hub-dir to flip the switch on the Hub\'s settings page');
    }
  } finally {
    section('Clean up: delete every synthetic workout');
    clockAheadMs = 0;
    const expected = onHub.size;
    const removeAll = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, ...Array.from({ length: 120 }, (_, i) => 100 + i)];
    for (const n of removeAll) health.remove(id(n));
    // Let any wait left by a failed step pass rather than skip the clean-up.
    let cleaned = await app.sync('manual');
    if (cleaned.kind === 'waiting') {
      await sleep(Math.max(0, Date.parse(cleaned.until) - Date.now()) + 1000);
      cleaned = await app.sync('manual');
    }
    expectEqual(`the Hub deletes all ${expected} workouts this run created, and answers not_found for ids it never had`, counts(cleaned)?.deleted, expected);
  }

  section('Disconnected on the Hub (401)');
  if (hubDir) {
    const tokenA = secureStore.items.get(KEY_TOKEN) ?? '';
    browser('disconnect', LABEL);
    expectEqual('a parent disconnects the phone on the Hub\'s Watch page: the next sync reports "no longer connected"', kind(await app.sync('manual')), 'no_longer_connected');
    expectEqual('...the token and the Hub address are gone from the Keychain stand-in', secureStore.items.size, 0);
    expectEqual('...and the app shows the notice once', [(await app.view()).connected, (await state()).endedByHub, (await state()).anchor], [false, true, null]);
    const dead = await hubClient.me({ hub: hub.origin, token: tokenA });
    expectEqual('...the old token stays refused', dead.ok ? 'accepted' : dead.failure.kind === 'refused' ? dead.failure.code : dead.failure.kind, 'unauthorized');

    section('Pair again, then disconnect from the app');
    const second = await pairFromLink(await getLink());
    if (!second) throw new Error('Second pairing failed.');
  } else {
    record('skip', 'disconnected on the Hub (401)', 'needs --hub-dir to press Disconnect on the Hub\'s Watch page');
    section('Disconnect from the app');
  }
  const tokenB = secureStore.items.get(KEY_TOKEN) ?? '';
  expectEqual('"Disconnect" in the app: POST /api/devices/unpair is accepted', await app.disconnect(), { hubTold: true });
  expectEqual('...the token is deleted on the phone', [secureStore.items.size, (await app.view()).connected], [0, false]);
  const after = await hubClient.me({ hub: hub.origin, token: tokenB });
  expectEqual('...and the Hub refuses that token from then on (401)', after.ok ? 'accepted' : after.failure.kind === 'refused' ? after.failure.code : after.failure.kind, 'unauthorized');

  section('What went over the wire');
  const allowed = new Set(['POST /api/devices/pair', 'GET /api/devices/me', 'POST /api/devices/workouts', 'POST /api/devices/unpair']);
  expectTrue('only the four routes of the contract were called', sent.every((s) => allowed.has(`${s.method} ${s.path}`)));
  expectTrue('no request held more than 100 workouts or 100 deletions', sent.every((s) => (s.workouts?.workouts?.length ?? 0) <= 100 && (s.workouts?.deleted?.length ?? 0) <= 100));
  expectTrue('no workout was sent with a 0 in an optional measurement', sent.every((s) => (s.workouts?.workouts ?? []).every((w) => w.avgHeartRate !== 0 && w.maxHeartRate !== 0 && w.activeEnergyKcal !== 0 && w.distanceMeters !== 0)));
}

main()
  .catch((error: unknown) => {
    record('FAIL', 'the check stopped early', error instanceof Error ? error.message : 'unknown error');
  })
  .finally(() => {
    const failed = results.filter((r) => r.result === 'FAIL').length;
    const skipped = results.filter((r) => r.result === 'skip').length;
    const passed = results.filter((r) => r.result === 'pass').length;
    process.stdout.write(`\n${passed} passed, ${failed} failed, ${skipped} skipped. ${sent.length} requests made.\n`);
    process.exit(failed === 0 ? 0 : 1);
  });
