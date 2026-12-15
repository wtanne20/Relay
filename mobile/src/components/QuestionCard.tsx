import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import type { PendingQuestion } from '../lib/types';
import { m3, radius, space, type } from './theme';
import { Icon } from './ui';

/**
 * Shown above the composer while the agent waits on a question it asked
 * with its notify tool. Same quiet card as the steps panel and the composer:
 * the question, its quick replies as a numbered list (press 1, 2 or 3 on a
 * keyboard), and a reminder that typing in the message box answers it too.
 */
export function QuestionCard({
  question,
  onAnswer,
}: {
  question: PendingQuestion;
  onAnswer: (answer: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const answer = async (a: string) => {
    if (busy !== null) return;
    setBusy(a);
    try {
      await onAnswer(a);
    } finally {
      setBusy(null);
    }
  };
  // On a keyboard, 1–3 pick a reply while the message box isn't focused.
  const latest = useRef(answer);
  latest.current = answer;
  useEffect(() => {
    if (Platform.OS !== 'web' || !question.replies.length) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      const n = Number(e.key);
      if (Number.isInteger(n) && n >= 1 && n <= question.replies.length) {
        e.preventDefault();
        latest.current(question.replies[n - 1]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [question.replies]);

  return (
    <View style={styles.card} accessibilityRole="alert">
      <View style={styles.head}>
        <Icon name="help-circle-outline" size={18} color={m3.primary} />
        <Text style={[type.labelLarge, styles.title]} numberOfLines={1}>
          {question.title || 'The agent has a question'}
        </Text>
        <View style={styles.wait}>
          <Icon name="clock-outline" size={14} color={m3.outline} />
          <Text style={[type.bodySmall, styles.waitText]} numberOfLines={1}>
            Waits until {waitLabel(question.until)}
          </Text>
        </View>
      </View>
      <Text style={[type.bodyLarge, styles.message]}>{question.message}</Text>
      {question.replies.length ? (
        <View style={styles.options}>
          {question.replies.map((r, i) => (
            <Pressable
              key={r}
              onPress={() => answer(r)}
              disabled={busy !== null}
              style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
                styles.option,
                (hovered || busy === r) && styles.optionHover,
                pressed && { backgroundColor: m3.surfaceContainerHighest },
                busy !== null && busy !== r && styles.optionDim,
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Answer: ${r}`}
            >
              {({ hovered }: { pressed: boolean; hovered?: boolean }) => (
                <>
                  <View style={[styles.num, i === 0 && styles.numFirst]}>
                    {busy === r ? (
                      <ActivityIndicator size={12} color={m3.primary} />
                    ) : (
                      <Text style={[type.labelMedium, { color: i === 0 ? m3.onPrimaryContainer : m3.onSurfaceVariant }]}>
                        {i + 1}
                      </Text>
                    )}
                  </View>
                  <Text style={[type.bodyLarge, styles.optionText]} numberOfLines={2}>
                    {r}
                  </Text>
                  <Icon name="arrow-right" size={18} color={hovered ? m3.onSurfaceVariant : 'transparent'} />
                </>
              )}
            </Pressable>
          ))}
        </View>
      ) : null}
      <View style={styles.foot}>
        <Icon name="pencil-outline" size={14} color={m3.outline} />
        <Text style={[type.bodySmall, styles.footText]}>
          {question.replies.length ? 'Or type your own answer below' : 'Type your answer below'}
        </Text>
      </View>
    </View>
  );
}

/** "4:30 PM" today, or the day and time for a long wait. */
function waitLabel(until: string): string {
  const d = new Date(until);
  if (Number.isNaN(d.getTime())) return 'you answer';
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** The agent's latest progress update while it works. */
export function ProgressStrip({ title, message, progress }: { title: string; message: string; progress?: number }) {
  const pct = typeof progress === 'number' ? Math.max(0, Math.min(100, Math.round(progress))) : null;
  return (
    <View style={styles.strip} accessibilityLabel={`${title}: ${message}${pct !== null ? `, ${pct}% done` : ''}`}>
      <View style={styles.stripHead}>
        <ActivityIndicator size={14} color={m3.primary} />
        <Text style={[type.bodyMedium, styles.stripText]} numberOfLines={2}>
          {title ? <Text style={styles.stripTitle}>{title} · </Text> : null}
          {message}
        </Text>
        {pct !== null ? <Text style={[type.labelMedium, styles.pct]}>{pct}%</Text> : null}
      </View>
      {pct !== null ? (
        <View style={styles.track}>
          <View style={[styles.fill, { width: `${pct}%` }]} />
        </View>
      ) : null}
    </View>
  );
}

/** The frame the question card, the progress strip and the steps panel share. */
export const trayFrame = {
  marginHorizontal: space.md,
  marginBottom: space.sm,
  borderRadius: radius.group,
  borderWidth: 1,
  borderColor: m3.outlineVariant,
  backgroundColor: m3.surfaceContainerLow,
} as const;

const styles = StyleSheet.create({
  card: { ...trayFrame, padding: space.md, paddingHorizontal: space.md + 2, gap: space.sm + 2 },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 24 },
  title: { flex: 1, minWidth: 0, color: m3.onSurfaceVariant },
  wait: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 },
  waitText: { color: m3.outline },
  message: { color: m3.onSurface },
  options: { gap: space.xs },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    minHeight: 44,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: radius.md,
    backgroundColor: m3.surfaceContainer,
  },
  optionHover: { backgroundColor: m3.surfaceContainerHigh },
  optionDim: { opacity: 0.5 },
  num: {
    width: 24,
    height: 24,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: m3.surfaceContainerHighest,
  },
  numFirst: { backgroundColor: m3.primaryContainer },
  optionText: { flex: 1, minWidth: 0, color: m3.onSurface },
  foot: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  footText: { color: m3.outline },
  strip: { ...trayFrame, paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.sm },
  stripHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  stripText: { flex: 1, minWidth: 0, color: m3.onSurface },
  stripTitle: { color: m3.onSurfaceVariant },
  pct: { color: m3.primary },
  track: { height: 3, borderRadius: 2, backgroundColor: m3.surfaceContainerHighest, overflow: 'hidden' },
  fill: { height: 3, borderRadius: 2, backgroundColor: m3.primary },
});
