import { createTeamworkSync } from '../core/app';
import { createHubClient } from '../core/hubClient';
import { healthSource } from './healthKit';
import { keychain } from './keychain';
import { stateFile } from './stateFile';

/** The app's one sync object, wired to the phone: HealthKit, the Keychain, a file, the clock and the network. */
export const teamworkSync = createTeamworkSync({
  clock: { now: () => new Date() },
  secureStore: keychain,
  stateStore: stateFile,
  hub: createHubClient({ fetch: (url, init) => fetch(url, init) }),
  health: healthSource,
});

/** A debug build may pair with a Hub on the same machine over plain http. A release build never does. */
export const ALLOW_INSECURE_LOCALHOST: boolean = __DEV__;
