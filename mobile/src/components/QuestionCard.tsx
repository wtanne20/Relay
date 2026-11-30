import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { PendingQuestion } from '../lib/types';
import { m3, radius, space, type } from './theme';
import { Button, Icon } from './ui';

/**
 * Shown above the composer while the agent waits on a question it asked
 * with its notify tool: the question, its quick replies, and a reminder
 * that typing in the message box answers it too.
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
    setBusy(a);
    try {
      await onAnswer(a);
    } finally {
      setBusy(null);
    }
  };
  return (
    <View style={styles.card} accessibilityRole="alert">
      <View style={styles.head}>
        <View style={styles.icon}>
          <Icon name="help" size={22} color={m3.tertiaryContainer} />
        </View>
        <View style={styles.grow}>
          <Text style={[type.labelMedium, styles.dim]} numberOfLines={1}>
            {question.title} · Question
          </Text>
          <Text style={[type.titleMedium, styles.text]}>{question.message}</Text>
        </View>
      </View>
      {question.replies.length ? (
        <View style={styles.row}>
          {question.replies.map((r, i) => (
            <Button
              key={r}
              title={r}
              variant={i === 0 ? 'filled' : 'outlined'}
              onPress={() => answer(r)}
              loading={busy === r}
              disabled={busy !== null}
              style={styles.grow}
            />
          ))}
        </View>
      ) : null}
      <Text style={[type.bodySmall, styles.dim]}>
        {question.replies.length ? 'Or type your own answer below.' : 'Type your answer below.'} The agent waits until{' '}
        {waitLabel(question.until)}.
      </Text>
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
  const pct = typeof progress === 'number' ? Math.max(0, Math.min(100, progress)) : null;
  return (
    <View style={styles.strip} accessibilityLabel={`${title}: ${message}${pct !== null ? `, ${pct}% done` : ''}`}>
      <View style={styles.stripHead}>
        <Icon name="progress-clock" size={16} color={m3.primary} />
        <Text style={[type.bodyMedium, styles.stripText]} numberOfLines={2}>
          {message}
        </Text>
        {pct !== null ? <Text style={[type.labelMedium, { color: m3.primary }]}>{pct}%</Text> : null}
      </View>
      {pct !== null ? (
        <View style={styles.track}>
          <View style={[styles.fill, { width: `${pct}%` }]} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    margin: space.md,
    marginBottom: 0,
    padding: space.lg,
    gap: space.md,
    borderRadius: radius.xl,
    backgroundColor: m3.tertiaryContainer,
  },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: space.md },
  icon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: m3.tertiary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  text: { color: m3.onTertiaryContainer },
  dim: { color: m3.onTertiaryContainer, opacity: 0.8 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  grow: { flexGrow: 1, flexBasis: 0, minWidth: 90 },
  strip: {
    marginHorizontal: space.md,
    marginTop: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    gap: space.xs,
    borderRadius: radius.lg,
    backgroundColor: m3.surfaceContainerHigh,
  },
  stripHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  stripText: { flex: 1, minWidth: 0, color: m3.onSurface },
  track: { height: 4, borderRadius: 2, backgroundColor: m3.surfaceContainerHighest, overflow: 'hidden' },
  fill: { height: 4, borderRadius: 2, backgroundColor: m3.primary },
});
