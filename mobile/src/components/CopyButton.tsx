import * as Clipboard from 'expo-clipboard';
import { memo, useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, type StyleProp, type ViewStyle } from 'react-native';

import { highlight, TOKEN_COLORS, type Token } from '../lib/highlight';
import { m3, radius } from './theme';
import { Icon } from './ui';

async function copyText(text: string): Promise<boolean> {
  try {
    return await Clipboard.setStringAsync(text);
  } catch {
    // Some desktop webviews block the async clipboard API; fall back to execCommand.
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    }
    return false;
  }
}

/**
 * "Copy" in the corner of a code or text block. `text` may be a function, so
 * long text is only built when it's pressed. Shows "Copied" for a moment.
 */
export function CopyButton({ text, style }: { text: string | (() => string); style?: StyleProp<ViewStyle> }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const onPress = async () => {
    const ok = await copyText(typeof text === 'function' ? text() : text);
    setState(ok ? 'copied' : 'failed');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 1600);
  };
  const color = state === 'copied' ? m3.primary : state === 'failed' ? m3.error : m3.onSurfaceVariant;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="Copy all"
      hitSlop={8}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        styles.button,
        (pressed || hovered) && { backgroundColor: m3.surfaceContainerHighest },
        style,
      ]}
    >
      <Icon name={state === 'copied' ? 'check' : state === 'failed' ? 'alert-circle-outline' : 'content-copy'} size={14} color={color} />
      <Text style={[styles.label, { color }]}>{state === 'copied' ? 'Copied' : state === 'failed' ? 'Failed' : 'Copy'}</Text>
    </Pressable>
  );
}

/** Coloured spans for tokens, to put inside a <Text>. */
export function TokenSpans({ tokens }: { tokens: Token[] }) {
  return (
    <>
      {tokens.map((t, i) =>
        t.kind === 'plain' ? (
          t.text
        ) : (
          <Text key={i} style={{ color: TOKEN_COLORS[t.kind], fontStyle: t.kind === 'comment' ? 'italic' : undefined }}>
            {t.text}
          </Text>
        ),
      )}
    </>
  );
}

/** Highlighted code, redrawn only when the code or language changes. */
export const HighlightedCode = memo(function HighlightedCode({ code, lang }: { code: string; lang: string }) {
  const tokens = highlight(code, lang);
  return <TokenSpans tokens={tokens} />;
});

const styles = StyleSheet.create({
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.sm,
  },
  label: { fontSize: 12, fontWeight: '600' },
});
