import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { ContextUse, Message } from '../lib/types';
import { Sheet } from './Sheet';
import { m3, radius, space, type } from './theme';
import { Icon, type IconName } from './ui';

/** The share of the room at which the server summarizes (compact::TRIGGER). */
const TRIGGER = 0.75;

/** The context use the latest reply reported, if any. */
export function latestContext(messages: Message[]): ContextUse | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const c = messages[i].stats?.context;
    if (c && c.size > 0) return c;
  }
  return null;
}

/** 17834 → "17.8k". */
export function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const k = n / 1000;
  return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
}

/**
 * A small pie by the Send button that fills as the chat takes up the
 * model's context, like Claude's. Tapping it shows what's in the context
 * and how much is left before older messages get summarized.
 */
export function ContextMeter({ use }: { use: ContextUse | null }) {
  const [open, setOpen] = useState(false);
  if (!use) return null;
  const share = Math.min(1, use.used / use.size);
  const nearSummary = use.used >= use.summarize_at * 0.85;
  const color = nearSummary ? m3.warning : m3.onSurfaceVariant;
  const slice = Math.min(8, Math.max(1, Math.ceil(share * 8)));
  const icon = `circle-slice-${slice}` as IconName;
  const label = `Context ${Math.round(share * 100)}% full: ${tokens(use.used)} of ${tokens(use.size)} tokens`;
  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        style={({ hovered, pressed }: { pressed: boolean; hovered?: boolean }) => [
          styles.chip,
          (hovered || pressed) && styles.chipHover,
        ]}
        accessibilityRole="button"
        accessibilityLabel={label}
      >
        <Icon name={icon} size={16} color={color} />
        <Text style={[styles.pct, { color }]}>{Math.round(share * 100)}%</Text>
      </Pressable>
      <ContextSheet visible={open} onClose={() => setOpen(false)} use={use} />
    </>
  );
}

function ContextSheet({ visible, onClose, use }: { visible: boolean; onClose: () => void; use: ContextUse }) {
  const room = use.summarize_at / TRIGGER;
  const reserve = Math.max(0, use.size - room);
  const fixed = Math.min(use.fixed, use.used);
  const chat = Math.max(0, use.used - fixed);
  const left = Math.max(0, use.summarize_at - use.used);
  const pct = (n: number) => `${(Math.min(1, n / use.size) * 100).toFixed(2)}%`;

  return (
    <Sheet visible={visible} onClose={onClose} title="Context">
      <Text style={[type.titleMedium, styles.headline]}>
        {tokens(use.used)} of {tokens(use.size)} tokens used ({Math.round((use.used / use.size) * 100)}%)
      </Text>
      <View style={styles.bar} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <View style={[styles.seg, { width: pct(fixed), backgroundColor: m3.tertiary }]} />
        <View style={[styles.seg, { width: pct(chat), backgroundColor: m3.primary }]} />
        <View style={[styles.reserve, { width: pct(reserve) }]} />
        <View style={[styles.mark, { left: pct(use.summarize_at) }]} />
      </View>
      <View style={styles.rows}>
        <Row color={m3.tertiary} label="System prompt and tools" value={`about ${tokens(fixed)}`} />
        <Row
          color={m3.primary}
          label={use.summarized ? 'Chat (summary and recent messages)' : 'Chat so far'}
          value={tokens(chat)}
        />
        <Row color={m3.surfaceContainerHighest} label="Left before summarizing" value={tokens(left)} />
        <Row color={m3.outlineVariant} label="Kept free for the reply" value={tokens(reserve)} />
      </View>
      <Text style={[type.bodyMedium, styles.note]}>
        At {tokens(use.summarize_at)} (the line on the bar), Relay first shortens old tool output, then summarizes
        older messages if that isn&apos;t enough. Your messages stay in the chat either way. A bigger Context length in
        Agent settings means fewer summaries, if the model still fits in your GPU.
      </Text>
      <Text style={[type.bodySmall, styles.note]}>As of the latest reply.</Text>
    </Sheet>
  );
}

function Row({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <View style={styles.row}>
      <View style={[styles.swatch, { backgroundColor: color }]} />
      <Text style={[type.bodyLarge, styles.grow]}>{label}</Text>
      <Text style={type.bodyMedium}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    height: 32,
    paddingHorizontal: space.sm,
    borderRadius: radius.pill,
  },
  chipHover: { backgroundColor: m3.surfaceContainerHighest },
  pct: { fontSize: 12, fontWeight: '500', fontVariant: ['tabular-nums'] },
  headline: { marginHorizontal: space.lg, marginBottom: space.md },
  bar: {
    flexDirection: 'row',
    height: 12,
    marginHorizontal: space.lg,
    borderRadius: 6,
    overflow: 'hidden',
    backgroundColor: m3.surfaceContainerHighest,
  },
  seg: { height: '100%' },
  reserve: { position: 'absolute', right: 0, top: 0, bottom: 0, backgroundColor: m3.outlineVariant },
  mark: { position: 'absolute', top: 0, bottom: 0, width: 2, marginLeft: -1, backgroundColor: m3.warning },
  rows: { marginTop: space.lg, marginHorizontal: space.lg, gap: space.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  swatch: { width: 12, height: 12, borderRadius: 3 },
  grow: { flex: 1 },
  note: { marginTop: space.md, marginHorizontal: space.lg },
});
