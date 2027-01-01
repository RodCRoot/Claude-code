import type { TeamworkSync } from '../core/app';
import { onWorkoutsChanged, turnOffBackgroundDelivery, turnOnBackgroundDelivery } from './healthKit';

/**
 * Keeps HealthKit's wake-ups in step with the connection.
 *
 * While the phone is connected and the Health question has been asked, the phone is asked to
 * wake this app when a workout is saved, and each wake runs one sync. As soon as the phone is
 * not connected any more (disconnect, or the Hub answered 401) the wake-ups are turned off.
 *
 * Started from `index.ts`, outside any screen, because a wake starts the app with no screen.
 */

let stop: (() => void) | null = null;
let turnedOff = false;
let chain: Promise<void> = Promise.resolve();

async function step(app: TeamworkSync): Promise<void> {
  const view = await app.view();
  const wanted = view.connected && view.state.healthAsked;
  if (wanted) {
    turnedOff = false;
    if (!view.state.backgroundOn) {
      // Setting it up replaces any earlier subscription, so subscribe again below.
      stop = null;
      await turnOnBackgroundDelivery();
    }
    // Subscribing also delivers a wake that arrived before this code was running.
    stop ??= onWorkoutsChanged(() => {
      void app.sync('background').catch(() => undefined);
    });
    if (!view.state.backgroundOn) await app.backgroundDeliveryTurnedOn();
  } else if (!turnedOff) {
    stop?.();
    stop = null;
    await turnOffBackgroundDelivery();
    turnedOff = true;
  }
}

export function keepBackgroundDeliveryInStep(app: TeamworkSync): void {
  const refresh = () => {
    chain = chain.then(() => step(app)).catch(() => undefined);
  };
  app.subscribe(refresh);
  refresh();
}
