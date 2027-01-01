import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';

import { useTheme } from './useTheme';

/**
 * The few building blocks every screen uses. Text sizes are in points and scale with the
 * phone's text size setting (Dynamic Type); nothing has a fixed height, so large text wraps
 * instead of being cut off. Every control is at least 48 points tall.
 */

export function Screen({ children }: { children: ReactNode }) {
  const theme = useTheme();
  return (
    <ScrollView
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={styles.screen}
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
    >
      {children}
    </ScrollView>
  );
}

export function Title({ children }: { children: string }) {
  const theme = useTheme();
  return (
    <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>
      {children}
    </Text>
  );
}

export function Heading({ children }: { children: string }) {
  const theme = useTheme();
  return (
    <Text accessibilityRole="header" style={[styles.heading, { color: theme.text }]}>
      {children}
    </Text>
  );
}

export function Body({ children, secondary = false }: { children: ReactNode; secondary?: boolean }) {
  const theme = useTheme();
  return <Text style={[styles.body, { color: secondary ? theme.secondaryText : theme.text }]}>{children}</Text>;
}

/** A block of plain text grouped together. */
export function Card({ children }: { children: ReactNode }) {
  const theme = useTheme();
  return <View style={[styles.card, { backgroundColor: theme.cardBackground }]}>{children}</View>;
}

/** Something the person should notice. The colour is never the only signal: the words say what it is. */
export function Notice({ children, action }: { children: string; action?: { label: string; onPress: () => void } }) {
  const theme = useTheme();
  return (
    <View style={[styles.notice, { backgroundColor: theme.attentionBackground, borderColor: theme.attentionBorder }]}>
      <Text accessibilityRole="alert" style={[styles.body, { color: theme.attentionText }]}>
        {children}
      </Text>
      {action ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={action.label}
          onPress={action.onPress}
          style={({ pressed }) => [styles.noticeAction, { borderColor: theme.attentionText, opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={[styles.buttonLabel, { color: theme.attentionText }]}>{action.label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function ErrorText({ children }: { children: string }) {
  const theme = useTheme();
  return (
    <Text accessibilityRole="alert" style={[styles.body, styles.errorText, { color: theme.error }]}>
      {children}
    </Text>
  );
}

type ButtonKind = 'primary' | 'outline' | 'danger';

export function Button({
  label,
  onPress,
  kind = 'primary',
  busy = false,
  busyLabel,
  disabled = false,
  hint,
}: {
  label: string;
  onPress: () => void;
  kind?: ButtonKind;
  busy?: boolean;
  /** What the button says, and VoiceOver reads, while it is working. */
  busyLabel?: string;
  disabled?: boolean;
  hint?: string;
}) {
  const theme = useTheme();
  const filled = kind === 'primary';
  const colour = kind === 'danger' ? theme.danger : theme.outline;
  const shown = busy && busyLabel ? busyLabel : label;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={shown}
      accessibilityHint={hint}
      accessibilityState={{ disabled: disabled || busy, busy }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        filled ? { backgroundColor: theme.primary, borderColor: theme.primary } : { backgroundColor: 'transparent', borderColor: colour },
        { opacity: pressed || disabled ? 0.6 : 1 },
      ]}
    >
      {busy ? <ActivityIndicator color={filled ? theme.onPrimary : colour} style={styles.spinner} /> : null}
      <Text style={[styles.buttonLabel, { color: filled ? theme.onPrimary : colour }]}>{shown}</Text>
    </Pressable>
  );
}

export function Field({
  label,
  hint,
  error,
  ...input
}: { label: string; hint: string; error?: string | null } & Pick<
  TextInputProps,
  'value' | 'onChangeText' | 'autoCapitalize' | 'keyboardType' | 'maxLength' | 'returnKeyType' | 'onSubmitEditing' | 'editable' | 'placeholder'
>) {
  const theme = useTheme();
  return (
    <View style={styles.field}>
      {/* The field itself carries the label for VoiceOver, so the visible label is not read twice. */}
      <Text accessibilityElementsHidden importantForAccessibility="no" style={[styles.label, { color: theme.text }]}>
        {label}
      </Text>
      <TextInput
        {...input}
        accessibilityLabel={label}
        accessibilityHint={hint}
        autoCorrect={false}
        spellCheck={false}
        autoComplete="off"
        textContentType="none"
        placeholderTextColor={theme.secondaryText}
        style={[styles.input, { color: theme.text, backgroundColor: theme.fieldBackground, borderColor: error ? theme.error : theme.fieldBorder }]}
      />
      <Text accessibilityElementsHidden importantForAccessibility="no" style={[styles.hint, { color: theme.secondaryText }]}>
        {hint}
      </Text>
      {error ? <ErrorText>{error}</ErrorText> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 20, paddingBottom: 48, gap: 16 },
  title: { fontSize: 28, fontWeight: '700' },
  heading: { fontSize: 20, fontWeight: '600', marginTop: 8 },
  body: { fontSize: 17, lineHeight: 24 },
  card: { borderRadius: 12, padding: 16, gap: 10 },
  notice: { borderRadius: 12, borderWidth: 1, padding: 16, gap: 12 },
  noticeAction: { alignSelf: 'flex-start', minHeight: 48, minWidth: 88, borderWidth: 1, borderRadius: 10, paddingHorizontal: 16, paddingVertical: 10, justifyContent: 'center', alignItems: 'center' },
  errorText: { fontWeight: '600' },
  button: { minHeight: 48, borderRadius: 12, borderWidth: 2, paddingHorizontal: 20, paddingVertical: 12, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center' },
  buttonLabel: { fontSize: 17, fontWeight: '600', textAlign: 'center' },
  spinner: { marginRight: 8 },
  field: { gap: 6 },
  label: { fontSize: 17, fontWeight: '600' },
  input: { minHeight: 48, borderWidth: 1.5, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 17 },
  hint: { fontSize: 15, lineHeight: 21 },
});
