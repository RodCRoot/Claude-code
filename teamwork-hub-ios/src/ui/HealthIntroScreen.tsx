import { useState } from 'react';
import { AccessibilityInfo } from 'react-native';

import type { TeamworkSync } from '../core/app';
import type { SyncState } from '../core/syncState';
import * as wording from '../core/wording';
import { Body, Button, ErrorText, Screen, Title } from './components';

/**
 * Shown once after pairing: a plain explanation first, and only when the person taps Continue
 * does the iPhone show its own question about Apple Health.
 */
export function HealthIntroScreen({
  app,
  state,
  health,
  onDisconnect,
}: {
  app: TeamworkSync;
  state: SyncState;
  health: { isAvailable: () => boolean; ask: () => Promise<void> };
  onDisconnect: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const onContinue = async () => {
    setBusy(true);
    setProblem(null);
    try {
      if (!health.isAvailable()) {
        setProblem(wording.HEALTH_NOT_AVAILABLE);
        AccessibilityInfo.announceForAccessibility(wording.HEALTH_NOT_AVAILABLE);
        return;
      }
      await health.ask();
      await app.healthPermissionAsked();
      void app.sync('manual').catch(() => undefined);
    } catch {
      setProblem(wording.HEALTH_ASK_FAILED);
      AccessibilityInfo.announceForAccessibility(wording.HEALTH_ASK_FAILED);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Title>{wording.HEALTH_INTRO.title}</Title>
      <Body>{wording.connectedFor(state.profile)}.</Body>
      {wording.HEALTH_INTRO.body.map((paragraph) => (
        <Body key={paragraph}>{paragraph}</Body>
      ))}
      {problem ? <ErrorText>{problem}</ErrorText> : null}
      <Button label={wording.BUTTONS.continue} busy={busy} onPress={() => void onContinue()} />
      <Button kind="danger" label={wording.BUTTONS.disconnect} disabled={busy} onPress={onDisconnect} />
    </Screen>
  );
}
