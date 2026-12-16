import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Linking } from 'react-native';

import { parsePairingLink } from './src/core/pairingLink';
import * as wording from './src/core/wording';
import { askToReadWorkouts, healthIsAvailable } from './src/native/healthKit';
import { ALLOW_INSECURE_LOCALHOST, teamworkSync } from './src/native/teamworkSync';
import { Body, Screen, Title } from './src/ui/components';
import { ConnectedScreen } from './src/ui/ConnectedScreen';
import { ConnectScreen, type OpenedLink } from './src/ui/ConnectScreen';
import { HealthIntroScreen } from './src/ui/HealthIntroScreen';
import { useTeamworkSync } from './src/ui/useTeamworkSync';

const health = { isAvailable: healthIsAvailable, ask: askToReadWorkouts };

export default function App() {
  const app = teamworkSync;
  const { view, storageNotReady } = useTeamworkSync(app);
  const [link, setLink] = useState<OpenedLink | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const linkCount = useRef(0);
  const connected = view?.connected ?? false;
  const connectedRef = useRef(false);
  useEffect(() => {
    connectedRef.current = connected;
  }, [connected]);

  // `teamworkhub://pair?code=...&hub=...`, from the iPhone Camera pointed at the Hub's picture.
  const onLink = useCallback((url: string | null | undefined) => {
    if (!url) return;
    const parsed = parsePairingLink(url, { allowInsecureLocalhost: ALLOW_INSECURE_LOCALHOST });
    if (!parsed.ok) {
      const problem = wording.linkProblem(parsed);
      if (problem) setNotice(problem);
      return;
    }
    if (connectedRef.current) {
      Alert.alert(wording.APP_NAME, wording.ALREADY_CONNECTED, [{ text: wording.BUTTONS.ok }]);
      return;
    }
    linkCount.current += 1;
    setNotice(null);
    setLink({ id: linkCount.current, codeDisplay: parsed.codeDisplay, hub: parsed.hub });
  }, []);

  const ready = view !== null;
  useEffect(() => {
    // Wait until the app knows whether it is connected, so a link is not offered to a connected phone.
    if (!ready) return;
    Linking.getInitialURL().then(onLink, () => undefined);
    const subscription = Linking.addEventListener('url', (event) => onLink(event.url));
    return () => subscription.remove();
  }, [ready, onLink]);

  const onDisconnect = useCallback(() => {
    Alert.alert(wording.DISCONNECT_CONFIRM.title, wording.DISCONNECT_CONFIRM.message, [
      { text: wording.BUTTONS.cancel, style: 'cancel' },
      {
        text: wording.BUTTONS.disconnect,
        style: 'destructive',
        onPress: () => {
          setLink(null);
          app.disconnect().then(
            (result) => setNotice(result.hubTold ? null : wording.DISCONNECTED_HUB_NOT_TOLD),
            () => undefined,
          );
        },
      },
    ]);
  }, [app]);

  let screen;
  if (view === null) {
    screen = (
      <Screen>
        <Title>{wording.APP_NAME}</Title>
        <Body>{storageNotReady ? wording.STORAGE_NOT_READY : wording.STARTING}</Body>
      </Screen>
    );
  } else if (!view.connected) {
    const endedNotice = view.state.endedByHub ? wording.ENDED_BY_HUB : null;
    screen = (
      <ConnectScreen
        key={link?.id ?? 0}
        app={app}
        link={link}
        onPaired={() => setLink(null)}
        notice={endedNotice ?? notice}
        onDismissNotice={() => {
          if (endedNotice) void app.dismissEndedNotice().catch(() => undefined);
          else setNotice(null);
        }}
        allowInsecureLocalhost={ALLOW_INSECURE_LOCALHOST}
      />
    );
  } else if (!view.state.healthAsked) {
    screen = <HealthIntroScreen app={app} state={view.state} health={health} onDisconnect={onDisconnect} />;
  } else {
    screen = <ConnectedScreen app={app} state={view.state} onDisconnect={onDisconnect} />;
  }

  return (
    <>
      <StatusBar style="auto" />
      {screen}
    </>
  );
}
