import { File, Paths } from 'expo-file-system';

import type { StateStore } from '../core/ports';

/**
 * Ordinary app storage: one small JSON file in the app's own documents folder. It holds where
 * the sync stands and what the screen shows (see `SyncState`). No token, no Hub address.
 */
const file = () => new File(Paths.document, 'sync-state.json');

export const stateFile: StateStore = {
  async read() {
    const f = file();
    if (!f.exists) return null;
    return f.text();
  },
  async write(value) {
    await file().write(value);
  },
  async clear() {
    const f = file();
    if (f.exists) f.delete();
  },
};
