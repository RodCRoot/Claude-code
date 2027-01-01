import { beforeEach, describe, expect, it } from 'vitest';
import { createTeamworkSync } from '../src/core/app';
import { KEY_HUB, KEY_TOKEN, loadConnection } from '../src/core/credentials';
import { deviceLabelToSend, disconnect, pair, startUp, type SessionDeps } from '../src/core/session';
import { fingerprint, initialState, loadState, loadStateOrInitial } from '../src/core/syncState';
import { FakeClock, FakeHealthSource, FakeHub, MemorySecureStore, MemoryStateStore } from './support/fakes';

const HUB = { origin: 'https://hub.example', host: 'hub.example' };

let hub: FakeHub;
let secureStore: MemorySecureStore;
let stateStore: MemoryStateStore;
let deps: SessionDeps;

beforeEach(() => {
  hub = new FakeHub(new FakeClock('2026-12-15T18:00:00.000Z'));
  secureStore = new MemorySecureStore();
  stateStore = new MemoryStateStore();
  deps = { hub, secureStore, stateStore };
});

describe('the name for this phone', () => {
  it('is what the person typed, tidied', () => {
    expect(deviceLabelToSend("  Sam's\n iPhone ")).toBe("Sam's  iPhone");
  });
  it('falls back to "iPhone" when left empty', () => {
    expect(deviceLabelToSend('   ')).toBe('iPhone');
  });
  it('is never longer than the Hub allows (60)', () => {
    expect(deviceLabelToSend('x'.repeat(200))).toHaveLength(60);
  });
});

describe('connecting with a code', () => {
  it('stores the token and the address in the Keychain and starts from nothing', async () => {
    stateStore.value = JSON.stringify({ ...initialState(), anchor: 'old', healthAsked: true });
    const outcome = await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' });
    expect(outcome).toEqual({ kind: 'paired', athleteFirstName: 'Ava', organizationName: 'Sample Gym' });
    expect(secureStore.items.get(KEY_TOKEN)).toBe(hub.validToken);
    expect(secureStore.items.get(KEY_HUB)).toBe('https://hub.example');
    const state = await loadStateOrInitial(stateStore);
    expect(state.anchor).toBeNull();
    expect(state.healthAsked).toBe(false);
    expect(state.profile).toEqual({ athleteFirstName: 'Ava', organizationName: 'Sample Gym', deviceLabel: 'iPhone' });
  });

  it('keeps the token out of ordinary storage', async () => {
    await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: 'iPhone' });
    expect(stateStore.value).not.toContain(hub.validToken!);
    expect(stateStore.value).not.toContain('hub.example');
    expect(stateStore.value).not.toContain('ABCD');
  });

  it.each([
    ['invalid_code', 400],
    ['not_enabled', 403],
    ['too_many_devices', 409],
    ['server_error', 500],
  ] as const)('reports %s from the Hub and stores nothing', async (code, status) => {
    hub.failNext('pair', { kind: 'refused', code, status, retryAfterSeconds: null });
    const outcome = await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' });
    expect(outcome).toEqual({ kind: 'refused', reason: code, retryAfterSeconds: null });
    expect(secureStore.items.size).toBe(0);
    expect(stateStore.value).toBeNull();
  });

  it('passes on how long to wait when the Hub says too many tries', async () => {
    hub.failNext('pair', { kind: 'refused', code: 'rate_limited', status: 429, retryAfterSeconds: 240 });
    expect(await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' })).toEqual({ kind: 'refused', reason: 'rate_limited', retryAfterSeconds: 240 });
  });

  it('says the Hub could not be reached, and treats an answer it does not know as unexpected', async () => {
    hub.failNext('pair', { kind: 'network' });
    expect(await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' })).toMatchObject({ kind: 'refused', reason: 'unreachable' });
    hub.failNext('pair', { kind: 'unexpected', status: 502, retryAfterSeconds: null });
    expect(await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' })).toMatchObject({ kind: 'refused', reason: 'unexpected' });
    hub.failNext('pair', { kind: 'refused', code: 'invalid_request', status: 400, retryAfterSeconds: null });
    expect(await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' })).toMatchObject({ kind: 'refused', reason: 'unexpected' });
  });
});

describe('disconnecting', () => {
  beforeEach(async () => {
    await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' });
  });

  it('tells the Hub, deletes the token and forgets the sync position', async () => {
    expect(await disconnect(deps)).toEqual({ hubTold: true });
    expect(hub.count('unpair')).toBe(1);
    expect(hub.validToken).toBeNull();
    expect(await loadConnection(secureStore)).toBeNull();
    expect(secureStore.items.size).toBe(0);
    expect(await loadStateOrInitial(stateStore)).toEqual(initialState());
  });

  it('deletes the token even when the Hub cannot be reached, and says the Hub was not told', async () => {
    hub.failNext('unpair', { kind: 'network' });
    expect(await disconnect(deps)).toEqual({ hubTold: false });
    expect(secureStore.items.size).toBe(0);
  });

  it('counts a 401 as told: the Hub had already ended the connection', async () => {
    hub.validToken = null;
    expect(await disconnect(deps)).toEqual({ hubTold: true });
    expect(secureStore.items.size).toBe(0);
  });

  it('does not call the Hub when there is nothing to disconnect', async () => {
    secureStore.items.clear();
    expect(await disconnect(deps)).toEqual({ hubTold: true });
    expect(hub.count('unpair')).toBe(0);
  });
});

describe('starting the app', () => {
  it('on a fresh installation deletes a token left in the Keychain by an earlier one, without calling the Hub', async () => {
    secureStore.items.set(KEY_TOKEN, 'tok_' + 'b'.repeat(39));
    secureStore.items.set(KEY_HUB, 'https://hub.example');
    await startUp(deps);
    expect(secureStore.items.size).toBe(0);
    expect(hub.calls).toEqual([]);
    expect((await loadState(stateStore)).status).toBe('ok');
  });

  it('keeps the connection on every later start', async () => {
    await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' });
    const before = stateStore.value;
    await startUp(deps);
    expect(await loadConnection(secureStore)).not.toBeNull();
    expect(stateStore.value).toBe(before);
  });

  it('keeps the token when the saved state cannot be understood, and starts the sync over', async () => {
    await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' });
    stateStore.value = '{not json';
    await startUp(deps);
    expect(await loadConnection(secureStore)).not.toBeNull();
    expect(await loadStateOrInitial(stateStore)).toEqual(initialState());
  });

  it('touches nothing when storage cannot be read yet, and tries again on the next call', async () => {
    await pair(deps, { hub: HUB, codeDisplay: 'ABCD-EFGH', deviceLabel: '' });
    const app = createTeamworkSync({ ...deps, clock: new FakeClock('2026-12-15T18:00:00.000Z'), health: new FakeHealthSource() });
    stateStore.failReads = true;
    await expect(app.startUp()).rejects.toThrow();
    expect(await loadConnection(secureStore)).not.toBeNull();
    stateStore.failReads = false;
    await expect(app.startUp()).resolves.toBeUndefined();
    expect((await app.view()).connected).toBe(true);
  });
});

describe('saved state', () => {
  it('is missing before anything was saved', async () => {
    expect(await loadState(stateStore)).toEqual({ status: 'missing' });
  });
  it('is unreadable when it is not this app\'s JSON, or from a version this app does not know', async () => {
    stateStore.value = 'null';
    expect(await loadState(stateStore)).toEqual({ status: 'unreadable' });
    stateStore.value = JSON.stringify({ ...initialState(), version: 2 });
    expect(await loadState(stateStore)).toEqual({ status: 'unreadable' });
  });
  it('fills in anything a saved state lacks', async () => {
    stateStore.value = JSON.stringify({ version: 1, anchor: 'abc' });
    const loaded = await loadState(stateStore);
    expect(loaded).toEqual({ status: 'ok', state: { ...initialState(), anchor: 'abc' } });
  });
  it('fingerprints the same payload the same way and a changed one differently', () => {
    expect(fingerprint({ a: 1, b: null })).toBe(fingerprint({ a: 1, b: null }));
    expect(fingerprint({ a: 1, b: null })).not.toBe(fingerprint({ a: 2, b: null }));
    expect(fingerprint({ a: 1 })).toMatch(/^[0-9a-f]{8}$/);
  });
});
