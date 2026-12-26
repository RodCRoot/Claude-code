import * as ExpoSecureStore from 'expo-secure-store';

import type { SecureStore } from '../core/ports';

/**
 * The Keychain, through expo-secure-store. Entries can be read after the phone has been unlocked
 * once since it was switched on (so a background wake can send while the screen is locked), and
 * they stay on this phone: they are not copied to another device from a backup.
 */
const OPTIONS: ExpoSecureStore.SecureStoreOptions = { keychainAccessible: ExpoSecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

export const keychain: SecureStore = {
  get: (key) => ExpoSecureStore.getItemAsync(key, OPTIONS),
  set: (key, value) => ExpoSecureStore.setItemAsync(key, value, OPTIONS),
  delete: (key) => ExpoSecureStore.deleteItemAsync(key, OPTIONS),
};
