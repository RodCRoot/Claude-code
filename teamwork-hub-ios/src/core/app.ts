import { loadConnection } from './credentials';
import type { HubAddress } from './pairingLink';
import { disconnect, pair, startUp, type PairOutcome } from './session';
import { runSync, type EngineDeps, type SyncOutcome, type Trigger } from './syncEngine';
import { initialState, loadStateOrInitial, saveState, type SyncState } from './syncState';

/**
 * The one object the screens and the background wake talk to. It runs one operation at a time
 * (a sync, a pairing, a disconnect), so a background wake and a tap on "Sync now" can never
 * write over each other, and it tells listeners when something changed.
 */

export interface AppView {
  connected: boolean;
  state: SyncState;
}

export interface TeamworkSync {
  /** Call once before anything else. */
  startUp(): Promise<void>;
  view(): Promise<AppView>;
  pair(input: { hub: HubAddress; codeDisplay: string; deviceLabel: string }): Promise<PairOutcome>;
  /** Record that the Health permission sheet has been asked for. Only after this is HealthKit read. */
  healthPermissionAsked(): Promise<void>;
  /** Record that the phone has been asked to wake this app when a workout is saved. */
  backgroundDeliveryTurnedOn(): Promise<void>;
  sync(trigger: Trigger): Promise<SyncOutcome>;
  disconnect(): Promise<{ hubTold: boolean }>;
  /** Forget the "no longer connected" notice once the person has seen it. */
  dismissEndedNotice(): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export function createTeamworkSync(deps: EngineDeps): TeamworkSync {
  const listeners = new Set<() => void>();
  let queue: Promise<unknown> = Promise.resolve();
  let syncInFlight: Promise<SyncOutcome> | null = null;
  let started: Promise<void> | null = null;

  const notify = () => {
    for (const listener of listeners) listener();
  };
  /** Run after everything already queued, whether that succeeded or not, then tell the listeners. */
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = queue.then(operation, operation);
    queue = run.then(notify, notify);
    return run;
  };
  /** Start-up runs once. If it could not finish (storage locked before the first unlock), the next call tries again. */
  const ready = () => {
    if (started) return started;
    const attempt = enqueue(() => startUp(deps));
    started = attempt;
    attempt.catch(() => {
      if (started === attempt) started = null;
    });
    return attempt;
  };

  return {
    startUp: ready,
    async view() {
      await ready();
      const [connection, state] = await Promise.all([loadConnection(deps.secureStore), loadStateOrInitial(deps.stateStore).catch(() => initialState())]);
      return { connected: connection !== null, state };
    },
    async pair(input) {
      await ready();
      return enqueue(() => pair(deps, input));
    },
    async healthPermissionAsked() {
      await ready();
      return enqueue(async () => {
        const state = await loadStateOrInitial(deps.stateStore);
        await saveState(deps.stateStore, { ...state, healthAsked: true });
      });
    },
    async backgroundDeliveryTurnedOn() {
      await ready();
      return enqueue(async () => {
        const state = await loadStateOrInitial(deps.stateStore);
        if (!state.backgroundOn) await saveState(deps.stateStore, { ...state, backgroundOn: true });
      });
    },
    async sync(trigger) {
      await ready();
      // A sync already waiting or running answers for this request too...
      if (syncInFlight) {
        const outcome = await syncInFlight;
        // ...unless it only said "too soon" and this request is the person pressing the button.
        if (!(trigger === 'manual' && outcome.kind === 'waiting' && outcome.reason === 'backoff')) return outcome;
      }
      const run = enqueue(() => runSync(deps, trigger));
      syncInFlight = run;
      const clear = () => {
        if (syncInFlight === run) syncInFlight = null;
      };
      run.then(clear, clear);
      return run;
    },
    async disconnect() {
      await ready();
      return enqueue(() => disconnect(deps));
    },
    async dismissEndedNotice() {
      await ready();
      return enqueue(async () => {
        const state = await loadStateOrInitial(deps.stateStore);
        if (state.endedByHub) await saveState(deps.stateStore, { ...state, endedByHub: false });
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
