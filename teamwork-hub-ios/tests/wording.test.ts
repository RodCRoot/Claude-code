import { describe, expect, it } from 'vitest';
import { parseHubAddress, parsePairingLink, normalizeCode } from '../src/core/pairingLink';
import { initialState, type SyncState } from '../src/core/syncState';
import * as wording from '../src/core/wording';

const at = (iso: string) => `<${iso}>`;
const state = (more: Partial<SyncState> = {}): SyncState => ({ ...initialState(), healthAsked: true, ...more });
const lineIds = (s: SyncState) => wording.statusLines(s, at).map((l) => l.id);
const line = (s: SyncState, id: wording.StatusLine['id']) => wording.statusLines(s, at).find((l) => l.id === id);
const COUNTS = { sent: 3, created: 3, updated: 0, unchanged: 0, rejected: 0, deleted: 0 };

describe('the connected screen', () => {
  it('says who the phone is connected for', () => {
    expect(wording.connectedFor({ athleteFirstName: 'Ava', organizationName: 'Sample Gym', deviceLabel: 'iPhone' })).toBe('Connected for Ava at Sample Gym');
    expect(wording.connectedFor(null)).toBe('Connected');
  });

  it('before any sync says so, and nothing else', () => {
    expect(lineIds(state())).toEqual(['last_sync']);
    expect(line(state(), 'last_sync')!.text).toBe('Last sync: none yet.');
  });

  it('after a sync shows when it was and how many workouts were sent', () => {
    const s = state({ lastSuccessAt: '2026-12-15T18:00:00.000Z', lastSuccessCounts: COUNTS, everFoundWorkouts: true });
    expect(lineIds(s)).toEqual(['last_sync', 'sent']);
    expect(line(s, 'last_sync')!.text).toBe('Last sync: <2026-12-15T18:00:00.000Z>.');
    expect(line(s, 'sent')!.text).toBe('Workouts sent in the last sync: 3.');
  });

  it('says when the Hub did not accept some, and that they will not be sent again', () => {
    const one = line(state({ lastSuccessAt: 'x', lastSuccessCounts: { ...COUNTS, rejected: 1 }, everFoundWorkouts: true }), 'not_accepted')!;
    expect(one.text).toContain('1 of them was not accepted');
    expect(one.text).toContain('It will not be sent again');
    const two = line(state({ lastSuccessAt: 'x', lastSuccessCounts: { ...COUNTS, rejected: 2 }, everFoundWorkouts: true }), 'not_accepted')!;
    expect(two.text).toContain('2 of them were not accepted');
  });

  it('says "paused by the gym" and hides other problems while paused', () => {
    const s = state({ syncEnabled: false, problem: 'unreachable' });
    expect(lineIds(s)).toEqual(['paused', 'last_sync']);
    expect(line(s, 'paused')!.text).toMatch(/^Paused by the gym\./);
    expect(line(s, 'paused')!.text).toContain('stays connected');
  });

  it('says it cannot reach the Hub, that nothing is lost, and when it will try again', () => {
    const text = line(state({ problem: 'unreachable', notBefore: '2026-12-15T18:05:00.000Z' }), 'problem')!.text;
    expect(text).toContain('Cannot reach the Hub right now');
    expect(text).toContain('Nothing is lost');
    expect(text).toContain('try again after <2026-12-15T18:05:00.000Z>');
  });

  it('has words for every other problem', () => {
    expect(line(state({ problem: 'rate_limited', notBefore: 'T' }), 'problem')!.text).toContain('asked this app to wait');
    expect(line(state({ problem: 'server_error' }), 'problem')!.text).toContain('could not take the workouts just now');
    expect(line(state({ problem: 'unexpected' }), 'problem')!.text).toContain('could not take the workouts just now');
    expect(line(state({ problem: 'health_unavailable' }), 'problem')!.text).toContain('Could not read Apple Health');
  });

  it('warns when the phone clock is more than 5 minutes ahead, and not at 5 minutes or less', () => {
    expect(lineIds(state({ clockAheadSeconds: 300 }))).not.toContain('clock');
    const text = line(state({ clockAheadSeconds: 1260 }), 'clock')!.text;
    expect(text).toContain('about 21 minutes ahead');
    expect(text).toContain('Set Automatically');
  });

  it('says how many workouts are waiting for the Hub clock', () => {
    expect(line(state({ heldBack: 1 }), 'held')!.text).toContain('1 workout is waiting');
    expect(line(state({ heldBack: 2 }), 'held')!.text).toContain('2 workouts are waiting');
  });

  it('when no workouts were found, says where to check the permission and claims nothing', () => {
    const text = line(state({ lastSuccessAt: 'x', lastSuccessCounts: { ...COUNTS, sent: 0, created: 0 } }), 'no_workouts')!.text;
    expect(text).toContain('No workouts were found from the last 30 days');
    expect(text).toContain('may not be allowed');
    expect(text).toContain('open the Health app');
    expect(text).not.toMatch(/permission (is|was) (denied|granted|off|on)/i);
  });

  it('does not show that guidance once a workout has been found, or before the first sync', () => {
    expect(lineIds(state({ lastSuccessAt: 'x', everFoundWorkouts: true }))).not.toContain('no_workouts');
    expect(lineIds(state())).not.toContain('no_workouts');
  });

  it('says when the Health question has not been asked yet', () => {
    expect(lineIds(state({ healthAsked: false }))).toEqual(['needs_permission', 'last_sync']);
  });
});

describe('the not-connected screen', () => {
  it('asks "Connect to <host>?"', () => {
    expect(wording.confirmConnect('hub.example').title).toBe('Connect to hub.example?');
    expect(wording.confirmConnect('hub.example').message).toContain('hub.example');
  });

  it('has a sentence for every way a typed code or address can be wrong', () => {
    for (const typed of ['', 'ABC', 'ABCD-EFG0']) {
      const result = normalizeCode(typed);
      if (result.ok) throw new Error('expected a problem');
      expect(wording.codeProblem(result).length).toBeGreaterThan(20);
    }
    for (const typed of ['', 'http://hub.example', 'not an address']) {
      const result = parseHubAddress(typed, { allowInsecureLocalhost: false });
      if (result.ok) throw new Error('expected a problem');
      expect(wording.hubProblem(result).length).toBeGreaterThan(20);
    }
    const notHttps = parseHubAddress('http://hub.example', { allowInsecureLocalhost: false });
    if (notHttps.ok) throw new Error('expected a problem');
    expect(wording.hubProblem(notHttps)).toContain('https://');
  });

  it('explains a pairing link it will not use, and stays quiet about a link that is not a pairing link', () => {
    const insecure = parsePairingLink('teamworkhub://pair?code=ABCD-EFGH&hub=http%3A%2F%2Fhub.example', { allowInsecureLocalhost: false });
    if (insecure.ok) throw new Error('expected a problem');
    expect(wording.linkProblem(insecure)).toContain('not secure');
    const incomplete = parsePairingLink('teamworkhub://pair?code=ABCD-EFGH', { allowInsecureLocalhost: false });
    if (incomplete.ok) throw new Error('expected a problem');
    expect(wording.linkProblem(incomplete)).toContain('not a complete pairing link');
    const other = parsePairingLink('teamworkhub://something-else', { allowInsecureLocalhost: false });
    if (other.ok) throw new Error('expected a problem');
    expect(wording.linkProblem(other)).toBeNull();
  });

  it('has a sentence for every answer the Hub can give to a code', () => {
    const reasons = ['invalid_code', 'not_enabled', 'too_many_devices', 'rate_limited', 'unreachable', 'server_error', 'unexpected'] as const;
    for (const reason of reasons) expect(wording.pairProblem(reason, 'hub.example', null).length).toBeGreaterThan(20);
    expect(wording.pairProblem('rate_limited', 'hub.example', 240)).toContain('Wait 4 minutes');
    expect(wording.pairProblem('rate_limited', 'hub.example', 30)).toContain('Wait 1 minute,');
    expect(wording.pairProblem('unreachable', 'hub.example', null)).toContain('hub.example');
  });

  it('says plainly when the Hub ended the connection', () => {
    expect(wording.ENDED_BY_HUB).toContain('no longer connected');
    expect(wording.ENDED_BY_HUB).toContain('new code');
  });
});

describe('wording rules', () => {
  const everything = JSON.stringify(wording) +
    wording.statusLines(state({ syncEnabled: false, healthAsked: false, lastSuccessAt: 'x', lastSuccessCounts: { ...COUNTS, rejected: 2 }, clockAheadSeconds: 900, heldBack: 2 }), at).map((l) => l.text).join(' ') +
    wording.statusLines(state({ problem: 'unreachable', notBefore: 'x', lastSuccessAt: 'x' }), at).map((l) => l.text).join(' ');

  it('makes no medical claim and gives no health advice', () => {
    expect(everything).not.toMatch(/\b(diagnos\w*|treat\w*|medical\w*|doctor|healthy|unhealthy|fitness level|recover\w*|injur\w*|should (train|rest|exercise))\b/i);
  });

  it('does not use developer words', () => {
    expect(everything).not.toMatch(/\b(token|anchor|API|HTTP [0-9]|401|429|JSON|payload|endpoint|backoff|HealthKit)\b/);
  });
});
