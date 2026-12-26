import { useState } from 'react';
import { AccessibilityInfo, Alert } from 'react-native';

import type { TeamworkSync } from '../core/app';
import { normalizeCode, parseHubAddress, type HubAddress } from '../core/pairingLink';
import { DEFAULT_DEVICE_LABEL, DEVICE_LABEL_MAX } from '../core/session';
import * as wording from '../core/wording';
import { Body, Button, Card, ErrorText, Field, Heading, Notice, Screen, Title } from './components';

/** A pairing link the app was opened with, already checked. `id` changes with every new link. */
export interface OpenedLink {
  id: number;
  codeDisplay: string;
  hub: HubAddress;
}

/**
 * The "not connected" screen: what the app does, the pairing code, and the Hub address unless a
 * scanned link supplied it. A link only fills the fields in; nothing is sent until the person has
 * tapped Connect and answered "Connect to <host>?".
 */
export function ConnectScreen({
  app,
  link,
  notice,
  onDismissNotice,
  onPaired,
  allowInsecureLocalhost,
}: {
  app: TeamworkSync;
  /** Fills the code and the address in. The screen is created afresh for each new link (see `App.tsx`). */
  link: OpenedLink | null;
  notice: string | null;
  onDismissNotice: () => void;
  onPaired: () => void;
  allowInsecureLocalhost: boolean;
}) {
  const [code, setCode] = useState(link?.codeDisplay ?? '');
  const [hubText, setHubText] = useState('');
  const [hubFromLink, setHubFromLink] = useState<HubAddress | null>(link?.hub ?? null);
  const [phoneName, setPhoneName] = useState(DEFAULT_DEVICE_LABEL);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [hubError, setHubError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const say = (text: string) => AccessibilityInfo.announceForAccessibility(text);

  const connect = async (hub: HubAddress, codeDisplay: string, deviceLabel: string) => {
    setBusy(true);
    setProblem(null);
    try {
      const outcome = await app.pair({ hub, codeDisplay, deviceLabel });
      if (outcome.kind === 'refused') {
        const text = wording.pairProblem(outcome.reason, hub.host, outcome.retryAfterSeconds);
        setProblem(text);
        say(text);
      } else {
        // The app shows the next screen by itself.
        onPaired();
      }
    } catch {
      const text = wording.pairProblem('unexpected', hub.host, null);
      setProblem(text);
      say(text);
    } finally {
      setBusy(false);
    }
  };

  /** Nothing is sent before the person has seen where it would go and agreed. */
  const ask = (hub: HubAddress, codeDisplay: string) => {
    const question = wording.confirmConnect(hub.host);
    const deviceLabel = phoneName;
    Alert.alert(question.title, question.message, [
      { text: wording.BUTTONS.cancel, style: 'cancel' },
      { text: wording.BUTTONS.connect, onPress: () => void connect(hub, codeDisplay, deviceLabel) },
    ]);
  };

  const onConnectPressed = () => {
    const checkedCode = normalizeCode(code);
    const checkedHub = hubFromLink ? ({ ok: true, hub: hubFromLink } as const) : parseHubAddress(hubText, { allowInsecureLocalhost });
    const nextCodeError = checkedCode.ok ? null : wording.codeProblem(checkedCode);
    const nextHubError = checkedHub.ok ? null : wording.hubProblem(checkedHub);
    setCodeError(nextCodeError);
    setHubError(nextHubError);
    setProblem(null);
    if (!checkedCode.ok || !checkedHub.ok) {
      say([nextCodeError, nextHubError].filter(Boolean).join(' '));
      return;
    }
    ask(checkedHub.hub, checkedCode.display);
  };

  return (
    <Screen>
      <Title>{wording.TITLES.notConnected}</Title>
      {notice ? <Notice action={{ label: wording.BUTTONS.ok, onPress: onDismissNotice }}>{notice}</Notice> : null}
      <Body>{wording.INTRO.what}</Body>

      <Heading>{wording.HOW_TO_CONNECT_TITLE}</Heading>
      <Body>{wording.INTRO.how}</Body>

      <Field
        label={wording.FIELDS.code.label}
        hint={wording.FIELDS.code.hint}
        error={codeError}
        value={code}
        onChangeText={(text) => {
          setCode(text);
          setCodeError(null);
        }}
        autoCapitalize="characters"
        maxLength={24}
        returnKeyType="done"
        editable={!busy}
      />

      {hubFromLink ? (
        <Card>
          <Body>{wording.fromLink(hubFromLink.host)}</Body>
          <Button
            kind="outline"
            label={wording.BUTTONS.useAnotherCode}
            disabled={busy}
            onPress={() => {
              setHubFromLink(null);
              setCode('');
            }}
          />
        </Card>
      ) : (
        <Field
          label={wording.FIELDS.hub.label}
          hint={wording.FIELDS.hub.hint}
          error={hubError}
          value={hubText}
          onChangeText={(text) => {
            setHubText(text);
            setHubError(null);
          }}
          autoCapitalize="none"
          keyboardType="url"
          maxLength={300}
          returnKeyType="done"
          editable={!busy}
        />
      )}

      <Field
        label={wording.FIELDS.phoneName.label}
        hint={wording.FIELDS.phoneName.hint}
        value={phoneName}
        onChangeText={setPhoneName}
        autoCapitalize="words"
        maxLength={DEVICE_LABEL_MAX}
        returnKeyType="done"
        editable={!busy}
      />

      {problem ? <ErrorText>{problem}</ErrorText> : null}
      <Button label={wording.BUTTONS.connect} busy={busy} busyLabel={wording.BUTTONS.connecting} onPress={onConnectPressed} />

      <Heading>{wording.WHAT_IS_SENT_TITLE}</Heading>
      <Body secondary>{wording.INTRO.reads}</Body>
    </Screen>
  );
}
