import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import type { AppView, TeamworkSync } from '../core/app';

/** The longest the screen itself waits to try again. Longer waits end when the app is next opened. */
const LONGEST_TIMER_MS = 2 * 60 * 60 * 1000;

/**
 * Connects a screen to the sync object: what to show, a sync whenever the app comes to the
 * front, and (while the app stays open) another try when a wait after a failure is over.
 */
export function useTeamworkSync(app: TeamworkSync): { view: AppView | null; storageNotReady: boolean } {
  const [view, setView] = useState<AppView | null>(null);
  const [storageNotReady, setStorageNotReady] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () => {
      app.view().then(
        (next) => {
          if (!alive) return;
          setView(next);
          setStorageNotReady(false);
        },
        () => {
          if (alive) setStorageNotReady(true);
        },
      );
    };
    const unsubscribe = app.subscribe(load);
    load();
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [app]);

  useEffect(() => {
    const run = () => {
      void app.sync('foreground').catch(() => undefined);
    };
    run();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') run();
    });
    return () => subscription.remove();
  }, [app]);

  const connected = view?.connected ?? false;
  const notBefore = view?.state.notBefore ?? null;
  useEffect(() => {
    if (!connected || notBefore === null) return;
    const wait = Date.parse(notBefore) - Date.now();
    if (Number.isNaN(wait) || wait > LONGEST_TIMER_MS) return;
    const timer = setTimeout(() => {
      void app.sync('foreground').catch(() => undefined);
    }, Math.max(wait, 0) + 1000);
    return () => clearTimeout(timer);
  }, [app, connected, notBefore]);

  return { view, storageNotReady };
}
