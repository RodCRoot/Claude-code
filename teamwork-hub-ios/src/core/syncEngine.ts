import { buildRequests, sortOldestFirst } from './batching';
import { clearConnection, loadConnection } from './credentials';
import type { HubClient, HubFailure, HubWorkout } from './hubClient';
import { EXTERNAL_ID_PATTERN, mapWorkout } from './mapWorkout';
import { AnchorNotUsableError, type Clock, type HealthSource, type SecureStore, type StateStore, type WorkoutQueryResult } from './ports';
import { fingerprint, initialState, loadStateOrInitial, saveState, ZERO_COUNTS, type Problem, type SyncCounts, type SyncState } from './syncState';

/**
 * The sync loop of docs/DEVICE-API.md, section 11.
 *
 * One run: ask the Hub who this phone is connected for; read from HealthKit what was added or
 * deleted since the saved anchor (the last 30 days when there is no anchor yet); send it oldest
 * first in requests of at most 100; and move the anchor only when the Hub has answered 200 for
 * every request. Whatever goes wrong before that leaves the anchor where it was, so the next
 * run reads the same workouts again and sends them again, which the Hub treats as harmless.
 */

export interface EngineDeps {
  clock: Clock;
  secureStore: SecureStore;
  stateStore: StateStore;
  hub: HubClient;
  health: HealthSource;
}

/** `manual` is the person pressing "Sync now"; the others are the app opening and the system waking it. */
export type Trigger = 'manual' | 'foreground' | 'background';

export type SyncOutcome =
  | { kind: 'not_connected' }
  /** The Hub answered 401. The token has been deleted; only a new code connects again. */
  | { kind: 'no_longer_connected' }
  /** Too soon after a failure (`backoff`) or after the Hub said to wait (`retry_after`). Nothing was sent. */
  | { kind: 'waiting'; reason: 'retry_after' | 'backoff'; until: string }
  /** The Health permission sheet has not been shown yet. HealthKit was not touched. */
  | { kind: 'needs_health_permission' }
  /** The gym has connecting turned off. Token and anchor are kept. */
  | { kind: 'paused' }
  | { kind: 'failed'; problem: Problem; nextAttemptAt: string | null }
  | { kind: 'synced'; counts: SyncCounts; heldBack: number; skipped: number };

const MINUTE = 60_000;
const DAY = 86_400_000;

/** The first sync reads workouts that started in the last 30 days. */
export const FIRST_SYNC_DAYS = 30;
/** The Hub refuses a workout that started more than 90 days ago, so later syncs do not read further back. */
export const MAX_AGE_DAYS = 90;
/** The Hub refuses a workout that starts or ends more than 5 minutes after its own clock. */
export const CLOCK_TOLERANCE_MS = 5 * MINUTE;
/** A workout further ahead than this is not a clock difference; it is sent and left to the Hub to refuse. */
export const HOLD_BACK_LIMIT_MS = 24 * 60 * MINUTE;
/** Waits after the 1st, 2nd, 3rd and every later failed attempt in a row. */
export const BACKOFF_MINUTES = [1, 5, 15, 60] as const;
/** A `Retry-After` longer than a day is treated as a day. The Hub's own windows are 10 minutes at most. */
export const MAX_RETRY_AFTER_SECONDS = 86_400;

const iso = (ms: number) => new Date(ms).toISOString();
const latestMoment = (w: HubWorkout) => Math.max(Date.parse(w.startedAt), Date.parse(w.endedAt));

export function backoffMinutes(failuresInARow: number): number {
  const index = Math.min(Math.max(failuresInARow, 1), BACKOFF_MINUTES.length) - 1;
  return BACKOFF_MINUTES[index]!;
}

/** Record a failed attempt: a growing wait, and never sooner than the Hub's `Retry-After`. */
function scheduleRetry(state: SyncState, problem: Problem, nowMs: number, retryAfterSeconds: number | null): void {
  state.problem = problem;
  state.failures += 1;
  let waitMs = backoffMinutes(state.failures) * MINUTE;
  if (retryAfterSeconds !== null && retryAfterSeconds > 0) {
    const retryAfterMs = Math.min(retryAfterSeconds, MAX_RETRY_AFTER_SECONDS) * 1000;
    state.retryAfterUntil = iso(nowMs + retryAfterMs);
    waitMs = Math.max(waitMs, retryAfterMs);
  }
  state.notBefore = iso(nowMs + waitMs);
}

export async function runSync(deps: EngineDeps, trigger: Trigger): Promise<SyncOutcome> {
  const connection = await loadConnection(deps.secureStore);
  if (!connection) return { kind: 'not_connected' };

  let state: SyncState;
  try {
    state = await loadStateOrInitial(deps.stateStore);
  } catch {
    // The app's own storage cannot be read right now. Touch nothing; the next run tries again.
    return { kind: 'failed', problem: 'unexpected', nextAttemptAt: null };
  }

  const startedMs = deps.clock.now().getTime();
  if (state.retryAfterUntil !== null && startedMs < Date.parse(state.retryAfterUntil)) {
    return { kind: 'waiting', reason: 'retry_after', until: state.retryAfterUntil };
  }
  if (trigger !== 'manual' && state.notBefore !== null && startedMs < Date.parse(state.notBefore)) {
    return { kind: 'waiting', reason: 'backoff', until: state.notBefore };
  }

  /** Whole-request failures, the same for `/me` and `/workouts` (contract, section 9). */
  const fail = async (failure: HubFailure): Promise<SyncOutcome> => {
    const nowMs = deps.clock.now().getTime();
    if (failure.kind === 'refused' && failure.code === 'unauthorized') {
      // Stop sending, delete the token, tell the person. Nothing else is kept from this connection.
      await clearConnection(deps.secureStore);
      await saveState(deps.stateStore, { ...initialState(), endedByHub: true });
      return { kind: 'no_longer_connected' };
    }
    if (failure.kind === 'refused' && failure.code === 'sync_paused') {
      // Keep the token and the anchor; try again the next time the app runs.
      state.syncEnabled = false;
      state.problem = null;
      await saveState(deps.stateStore, state);
      return { kind: 'paused' };
    }
    const problem: Problem =
      failure.kind === 'network' ? 'unreachable' : failure.kind === 'unexpected' ? 'unexpected' : failure.code === 'rate_limited' ? 'rate_limited' : failure.code === 'server_error' ? 'server_error' : 'unexpected';
    scheduleRetry(state, problem, nowMs, failure.kind === 'network' ? null : failure.retryAfterSeconds);
    await saveState(deps.stateStore, state);
    return { kind: 'failed', problem, nextAttemptAt: state.notBefore };
  };

  // 1. Who is this phone connected for, and may it send?
  const me = await deps.hub.me(connection);
  if (!me.ok) return fail(me.failure);
  const phoneMs = deps.clock.now().getTime();
  const serverMs = Date.parse(me.value.serverTime);
  state.profile = { athleteFirstName: me.value.athleteFirstName, organizationName: me.value.organizationName, deviceLabel: me.value.deviceLabel };
  state.syncEnabled = me.value.syncEnabled;
  state.clockAheadSeconds = Math.max(0, Math.round((phoneMs - serverMs) / 1000));
  if (!me.value.syncEnabled) {
    state.problem = null;
    await saveState(deps.stateStore, state);
    return { kind: 'paused' };
  }
  if (!state.healthAsked) {
    await saveState(deps.stateStore, state);
    return { kind: 'needs_health_permission' };
  }

  // 2. What was added or deleted since the anchor.
  const healthFailed = async (): Promise<SyncOutcome> => {
    // Not the Hub's doing, so no growing wait: the next time the app runs it simply tries again.
    state.problem = 'health_unavailable';
    await saveState(deps.stateStore, state);
    return { kind: 'failed', problem: 'health_unavailable', nextAttemptAt: null };
  };
  const read = (anchor: string | null) =>
    deps.health.queryWorkouts({ anchor, startedOnOrAfter: new Date(phoneMs - (anchor === null ? FIRST_SYNC_DAYS : MAX_AGE_DAYS) * DAY) });
  let found: WorkoutQueryResult;
  try {
    found = await read(state.anchor);
  } catch (error) {
    if (!(error instanceof AnchorNotUsableError) || state.anchor === null) return healthFailed();
    // The saved anchor is damaged. Start over as a first sync; the Hub answers "unchanged" for what it has.
    state.anchor = null;
    state.settled = {};
    try {
      found = await read(null);
    } catch {
      return healthFailed();
    }
  }

  const deletedIds = [...new Set(found.deletedIds.filter((id) => EXTERNAL_ID_PATTERN.test(id)))];
  const deleted = new Set(deletedIds);
  const mapped = new Map<string, HubWorkout>();
  let skipped = 0;
  for (const workout of found.workouts) {
    if (deleted.has(workout.uuid)) continue;
    if (workout.startDate.getTime() < phoneMs - MAX_AGE_DAYS * DAY) {
      skipped += 1;
      continue;
    }
    let result;
    try {
      result = mapWorkout(workout, await deps.health.statisticsFor(workout));
    } catch {
      return healthFailed();
    }
    if (result.ok) mapped.set(result.workout.externalId, result.workout);
    else skipped += 1;
  }

  // 3. Oldest first; leave out what the Hub has already answered for; hold back what its clock would refuse.
  const pending = sortOldestFirst([...mapped.values()]).filter((w) => state.settled[w.externalId] !== fingerprint(w));
  const horizonMs = serverMs + CLOCK_TOLERANCE_MS;
  const isHeld = (w: HubWorkout) => latestMoment(w) > horizonMs && latestMoment(w) <= serverMs + HOLD_BACK_LIMIT_MS;
  const held = pending.filter(isHeld);
  const sendNow = pending.filter((w) => !isHeld(w));

  // 4. Send. Every request must be answered 200 before the anchor moves.
  const counts: SyncCounts = { ...ZERO_COUNTS };
  for (const request of buildRequests(sendNow, deletedIds)) {
    const answer = await deps.hub.postWorkouts(connection, request);
    if (!answer.ok) return fail(answer.failure);
    const sent = request.workouts ?? [];
    const results = answer.value.results;
    if (results.length !== sent.length || results.some((r) => sent[r.index] === undefined)) {
      return fail({ kind: 'unexpected', status: 200, retryAfterSeconds: null });
    }
    for (const result of results) {
      // created, updated, unchanged or rejected: this workout is done. A rejected one is not sent again unchanged.
      const workout = sent[result.index]!;
      state.settled[workout.externalId] = fingerprint(workout);
      counts[result.status] += 1;
    }
    counts.sent += sent.length;
    counts.deleted += answer.value.deleted.filter((d) => d.status === 'deleted').length;
    await saveState(deps.stateStore, state);
  }

  // 5. Everything was accepted. Move the anchor, unless a workout is still waiting for the Hub's clock.
  const finishedMs = deps.clock.now().getTime();
  if (held.length === 0) {
    state.anchor = found.newAnchor;
    state.settled = {};
    state.notBefore = null;
  } else {
    // Try again when the earliest held workout is no longer ahead of the Hub's clock.
    const eligibleAtServerMs = Math.min(...held.map(latestMoment)) - CLOCK_TOLERANCE_MS;
    state.notBefore = iso(Math.max(finishedMs, eligibleAtServerMs + (phoneMs - serverMs)) + 5_000);
  }
  state.heldBack = held.length;
  state.problem = null;
  state.failures = 0;
  state.retryAfterUntil = null;
  state.lastSuccessAt = iso(finishedMs);
  state.lastSuccessCounts = counts;
  if (found.workouts.length > 0) state.everFoundWorkouts = true;
  await saveState(deps.stateStore, state);
  return { kind: 'synced', counts, heldBack: held.length, skipped };
}
