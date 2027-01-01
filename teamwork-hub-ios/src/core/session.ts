import { clearConnection, loadConnection, saveConnection } from './credentials';
import type { HubClient } from './hubClient';
import type { HubAddress } from './pairingLink';
import type { SecureStore, StateStore } from './ports';
import { initialState, loadState, saveState } from './syncState';
import { cleanText, truncate } from './text';

/** Connecting and disconnecting (contract, sections 3 and 7), and what happens on a fresh install. */

export interface SessionDeps {
  secureStore: SecureStore;
  stateStore: StateStore;
  hub: HubClient;
}

export const DEVICE_LABEL_MAX = 60;
export const DEFAULT_DEVICE_LABEL = 'iPhone';

/** What the family will see on the Hub's Watch page. Never a serial number or any other identifier. */
export function deviceLabelToSend(typed: string): string {
  const label = truncate(cleanText(typed), DEVICE_LABEL_MAX);
  return label === '' ? DEFAULT_DEVICE_LABEL : label;
}

export type PairRefusal =
  /** Unknown, expired or already used. The Hub never says which. */
  | 'invalid_code'
  /** The gym has connecting turned off. The code stays unused. */
  | 'not_enabled'
  /** Three phones are already connected for this athlete. */
  | 'too_many_devices'
  | 'rate_limited'
  | 'unreachable'
  | 'server_error'
  | 'unexpected';

export type PairOutcome =
  | { kind: 'paired'; athleteFirstName: string; organizationName: string }
  | { kind: 'refused'; reason: PairRefusal; retryAfterSeconds: number | null };

/**
 * `POST /api/devices/pair`, then store the token and the Hub address in the Keychain.
 * `code` is already normalised (see `normalizeCode`) and `hub` already checked (see
 * `parseHubAddress`): this function is never given an address that is not https.
 */
export async function pair(deps: SessionDeps, input: { hub: HubAddress; codeDisplay: string; deviceLabel: string }): Promise<PairOutcome> {
  const deviceLabel = deviceLabelToSend(input.deviceLabel);
  const answer = await deps.hub.pair(input.hub.origin, { code: input.codeDisplay, deviceLabel });
  if (!answer.ok) {
    const f = answer.failure;
    if (f.kind === 'network') return { kind: 'refused', reason: 'unreachable', retryAfterSeconds: null };
    if (f.kind === 'unexpected') return { kind: 'refused', reason: 'unexpected', retryAfterSeconds: f.retryAfterSeconds };
    const reason: PairRefusal =
      f.code === 'invalid_code' || f.code === 'not_enabled' || f.code === 'too_many_devices' || f.code === 'rate_limited' || f.code === 'server_error' ? f.code : 'unexpected';
    return { kind: 'refused', reason, retryAfterSeconds: f.retryAfterSeconds };
  }
  await saveConnection(deps.secureStore, { hub: input.hub.origin, token: answer.value.token });
  // A new connection starts from nothing: no anchor from an earlier connection, so the first sync runs again.
  await saveState(deps.stateStore, {
    ...initialState(),
    profile: { athleteFirstName: answer.value.athleteFirstName, organizationName: answer.value.organizationName, deviceLabel },
  });
  return { kind: 'paired', athleteFirstName: answer.value.athleteFirstName, organizationName: answer.value.organizationName };
}

/**
 * "Disconnect" in the app: `POST /api/devices/unpair`, then delete the token.
 *
 * The token is deleted whether or not the Hub could be reached, because the person asked this
 * phone to stop sending. `hubTold` is false when the Hub did not hear about it; its Watch page
 * then still lists this phone until someone removes it there.
 */
export async function disconnect(deps: SessionDeps): Promise<{ hubTold: boolean }> {
  const connection = await loadConnection(deps.secureStore);
  let hubTold = true;
  if (connection) {
    const answer = await deps.hub.unpair(connection);
    // 401 means the Hub had already ended this connection.
    hubTold = answer.ok || (answer.failure.kind === 'refused' && answer.failure.code === 'unauthorized');
  }
  await clearConnection(deps.secureStore);
  await saveState(deps.stateStore, initialState());
  return { hubTold };
}

/**
 * Run once when the app starts. iOS keeps Keychain entries when an app is deleted, so a fresh
 * installation can find a token left by an earlier one. That token is deleted (on this phone
 * only): a reinstalled app connects again with a new code, like a new phone would.
 */
export async function startUp(deps: SessionDeps): Promise<void> {
  const loaded = await loadState(deps.stateStore);
  if (loaded.status === 'ok') return;
  if (loaded.status === 'missing') await clearConnection(deps.secureStore);
  await saveState(deps.stateStore, initialState());
}
