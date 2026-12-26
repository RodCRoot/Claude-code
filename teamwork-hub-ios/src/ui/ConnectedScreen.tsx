import { useState } from 'react';
import { AccessibilityInfo } from 'react-native';

import type { TeamworkSync } from '../core/app';
import type { SyncState } from '../core/syncState';
import * as wording from '../core/wording';
import { Body, Button, Card, Notice, Screen, Title } from './components';
import { formatTime } from './formatTime';

/**
 * The connected screen: who the phone is connected for, when it last sent workouts and how
 * many, anything that is in the way (paused by the gym, cannot reach the Hub, the clock), and
 * the two buttons.
 */
export function ConnectedScreen({ app, state, onDisconnect }: { app: TeamworkSync; state: SyncState; onDisconnect: () => void }) {
  const [syncing, setSyncing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const onSyncNow = async () => {
    setSyncing(true);
    setMessage(null);
    try {
      const outcome = await app.sync('manual');
      if (outcome.kind === 'waiting') {
        setMessage(wording.waitingMessage(outcome.until, formatTime));
      } else if (outcome.kind === 'synced') {
        AccessibilityInfo.announceForAccessibility(wording.syncedAnnouncement(outcome.counts.sent));
      }
      // Every other result is described by the lines on the screen.
    } catch {
      setMessage(wording.STORAGE_NOT_READY);
    } finally {
      setSyncing(false);
    }
  };

  const lines = wording.statusLines(state, formatTime);
  const plain = lines.filter((line) => line.tone === 'plain');
  const attention = lines.filter((line) => line.tone === 'attention');

  return (
    <Screen>
      <Title>{wording.connectedFor(state.profile)}</Title>

      {attention.map((line) => (
        <Notice key={line.id}>{line.text}</Notice>
      ))}

      <Card>
        {plain.map((line) => (
          <Body key={line.id}>{line.text}</Body>
        ))}
      </Card>

      {message ? <Notice>{message}</Notice> : null}
      <Button label={wording.BUTTONS.syncNow} busy={syncing} busyLabel={wording.BUTTONS.syncing} onPress={() => void onSyncNow()} />

      <Body secondary>{wording.BACKGROUND_NOTE}</Body>
      <Body secondary>{wording.INTRO.reads}</Body>

      <Button kind="danger" label={wording.BUTTONS.disconnect} disabled={syncing} onPress={onDisconnect} />
    </Screen>
  );
}
