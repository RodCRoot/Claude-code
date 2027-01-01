import type { Connection } from './hubClient';
import type { SecureStore } from './ports';

/**
 * The device token and the Hub address. Both live in the Keychain and nowhere else: not in the
 * sync state, not in memory longer than a call needs them, never in a log.
 */

export const KEY_TOKEN = 'teamwork.device_token';
export const KEY_HUB = 'teamwork.hub_origin';

/** The Hub's token: 43 characters of `A-Z a-z 0-9 _ -`. Anything else in the Keychain is not a token. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,200}$/;

export async function loadConnection(store: SecureStore): Promise<Connection | null> {
  const [token, hub] = await Promise.all([store.get(KEY_TOKEN), store.get(KEY_HUB)]);
  if (!token || !hub || !TOKEN_PATTERN.test(token)) return null;
  return { token, hub };
}

export async function saveConnection(store: SecureStore, connection: Connection): Promise<void> {
  // The address first: a token without an address is never used, an address without a token is harmless.
  await store.set(KEY_HUB, connection.hub);
  await store.set(KEY_TOKEN, connection.token);
}

export async function clearConnection(store: SecureStore): Promise<void> {
  await store.delete(KEY_TOKEN);
  await store.delete(KEY_HUB);
}
