import type { StateStore } from './ports';

/**
 * What the app remembers between runs, in ordinary app storage: where the sync stands and what
 * to show. No token, no Hub address, no pairing code and no workout values are kept here.
 */

export interface SyncCounts {
  /** Workouts in the requests the Hub answered. */
  sent: number;
  created: number;
  updated: number;
  unchanged: number;
  rejected: number;
  deleted: number;
}

export const ZERO_COUNTS: SyncCounts = { sent: 0, created: 0, updated: 0, unchanged: 0, rejected: 0, deleted: 0 };

export type Problem =
  /** No answer from the Hub. */
  | 'unreachable'
  /** The Hub asked the app to slow down. */
  | 'rate_limited'
  /** The Hub reported a failure of its own. */
  | 'server_error'
  /** An answer this app does not understand, or one that points at a mistake in the app. */
  | 'unexpected'
  /** Apple Health could not be read (for example the phone is locked). */
  | 'health_unavailable';

export interface SyncState {
  version: 1;
  /** True once this installation has started; lets a fresh install notice a token left in the Keychain by an earlier one. */
  installed: boolean;
  /** For "Connected for <first name> at <gym>". From the Hub's own answers. */
  profile: { athleteFirstName: string; organizationName: string; deviceLabel: string } | null;
  /** True once the Health permission sheet has been asked for. HealthKit must not be queried before. */
  healthAsked: boolean;
  /** True once the phone has been asked to wake this app when a workout is saved. Set again after every new connection. */
  backgroundOn: boolean;
  /** HealthKit's anchor after the last complete sync. Null until the first sync has finished. */
  anchor: string | null;
  /**
   * Workouts the Hub has already answered for while the anchor could not move (a later request
   * failed, or a workout is being held back). Id to a fingerprint of what was sent, so an
   * unchanged workout is not sent again and a rejected one is not retried. Emptied when the
   * anchor moves.
   */
  settled: Record<string, string>;
  lastSuccessAt: string | null;
  lastSuccessCounts: SyncCounts | null;
  /** Whether any sync has ever found a workout. Decides if the "check the permission" guidance shows. */
  everFoundWorkouts: boolean;
  /** False while the gym has connecting turned off. */
  syncEnabled: boolean;
  /** Seconds this phone's clock was ahead of the Hub's at the last check; shown when over the tolerance. */
  clockAheadSeconds: number;
  /** Workouts waiting because they end later than the Hub's clock allows. */
  heldBack: number;
  /** True after the Hub answered 401: the token was dropped. Shown once on the "not connected" screen. */
  endedByHub: boolean;
  /** Why the last attempt did not finish, or null when it did. */
  problem: Problem | null;
  /** Consecutive attempts that did not finish. Decides the wait before the next one. */
  failures: number;
  /** Automatic attempts wait until this time. "Sync now" may go sooner. */
  notBefore: string | null;
  /** From the Hub's `Retry-After`. Nothing is sent before this time, "Sync now" included. */
  retryAfterUntil: string | null;
}

export function initialState(): SyncState {
  return {
    version: 1,
    installed: true,
    profile: null,
    healthAsked: false,
    backgroundOn: false,
    anchor: null,
    settled: {},
    lastSuccessAt: null,
    lastSuccessCounts: null,
    everFoundWorkouts: false,
    syncEnabled: true,
    clockAheadSeconds: 0,
    heldBack: 0,
    endedByHub: false,
    problem: null,
    failures: 0,
    notBefore: null,
    retryAfterUntil: null,
  };
}

export type LoadedState =
  /** Nothing has ever been saved: a fresh installation. */
  | { status: 'missing' }
  /** Something is saved but cannot be understood. The next sync starts over, which is harmless. */
  | { status: 'unreadable' }
  | { status: 'ok'; state: SyncState };

/** Read the saved state. Throws only when the storage itself cannot be read (for example before the phone's first unlock). */
export async function loadState(store: StateStore): Promise<LoadedState> {
  const text = await store.read();
  if (text === null) return { status: 'missing' };
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || (parsed as { version?: unknown }).version !== 1) return { status: 'unreadable' };
    return { status: 'ok', state: { ...initialState(), ...(parsed as Partial<SyncState>), version: 1 } };
  } catch {
    return { status: 'unreadable' };
  }
}

export async function loadStateOrInitial(store: StateStore): Promise<SyncState> {
  const loaded = await loadState(store);
  return loaded.status === 'ok' ? loaded.state : initialState();
}

export async function saveState(store: StateStore, state: SyncState): Promise<void> {
  await store.write(JSON.stringify(state));
}

/** A short, stable fingerprint of a payload (FNV-1a). Not a secret and not reversible to the values in any useful way. */
export function fingerprint(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
