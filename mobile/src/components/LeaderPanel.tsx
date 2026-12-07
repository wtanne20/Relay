import { router } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useClient } from '../lib/connection';
import { loadFlag, saveFlag } from '../lib/storage';
import type { Delegation, DelegationStatus } from '../lib/types';
import { m3, radius, space, type } from './theme';
import { Icon, type IconName } from './ui';

const POLL_MS = 2000;
const ACTIVE: DelegationStatus[] = ['queued', 'running', 'checking', 'verifying'];

export function isActive(d: Delegation): boolean {
  return ACTIVE.includes(d.status);
}

/** What a step is doing, in a few words. */
export function phaseLabel(d: Delegation): string {
  switch (d.status) {
    case 'queued':
      return 'Waiting its turn';
    case 'running':
      return 'A worker is on it';
    case 'checking':
      return 'Relay is running the checks';
    case 'verifying':
      return 'Reviewing it against your words';
    case 'passed':
      return 'Passed the checks and the review';
    case 'stopped':
      return 'Stopped';
    case 'failed':
      return `Not done: ${firstProblem(d)}`;
  }
}

function firstProblem(d: Delegation): string {
  if (d.error) return d.error;
  if (d.report && d.report.status !== 'done') return `the worker reported ${d.report.status}`;
  if (!d.report) return "the worker didn't report";
  const bad = d.checks.find((c) => !c.passed);
  if (bad) return `${bad.check} failed`;
  if (d.verdict && d.verdict.verdict !== 'pass') return d.verdict.reason || `review ${d.verdict.verdict}`;
  return 'see the worker chat';
}

function statusIcon(d: Delegation): { name: IconName; color: string } | null {
  switch (d.status) {
    case 'passed':
      return { name: 'check-circle', color: m3.success };
    case 'failed':
      return { name: 'close-circle', color: m3.error };
    case 'stopped':
      return { name: 'stop-circle-outline', color: m3.onSurfaceVariant };
    default:
      return null;
  }
}

/** Keeps a chat's delegations fresh while anything moves. */
function useDelegations(sessionId: string, running: boolean) {
  const client = useClient();
  const [list, setList] = useState<Delegation[]>([]);
  const [parent, setParent] = useState<Delegation | null>(null);
  const [limit, setLimit] = useState(12);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useCallback(async () => {
    if (!client) return false;
    try {
      const d = await client.delegations(sessionId);
      setList(d.delegations);
      setParent(d.parent);
      setLimit(d.limit);
      return d.active > 0 || (d.parent ? isActive(d.parent) : false);
    } catch {
      return false;
    }
  }, [client, sessionId]);
  useEffect(() => {
    let alive = true;
    const loop = async () => {
      const moving = await load();
      if (alive && (moving || running)) timer.current = setTimeout(loop, POLL_MS);
    };
    loop();
    return () => {
      alive = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load, running]);
  return { list, parent, limit };
}

function latestRounds(all: Delegation[]): Delegation[] {
  const byStep = new Map<number, Delegation>();
  for (const d of all) byStep.set(d.step || byStep.size + 1, d);
  return [...byStep.values()];
}

const SHOWN_KEY = 'relay.leaderSteps';

/**
 * Whether the steps panel (or a worker's banner) is on screen. Hidden, it
 * takes no room at all; the button in the chat's header brings it back.
 * Remembered on this device.
 */
export function useStepsShown(): [boolean, () => void] {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    loadFlag(SHOWN_KEY)
      .then((v) => setShown(v !== 'hidden'))
      .catch(() => undefined);
  }, []);
  const toggle = useCallback(() => {
    setShown((s) => {
      saveFlag(SHOWN_KEY, s ? 'hidden' : 'shown').catch(() => undefined);
      return !s;
    });
  }, []);
  return [shown, toggle];
}

/** A task leader's steps: what each worker is doing and how its result checked out. */
export function LeaderPanel({
  sessionId,
  running,
  onHide,
}: {
  sessionId: string;
  running: boolean;
  /** Takes the panel off the screen (the header button brings it back). */
  onHide: () => void;
}) {
  const { list: all } = useDelegations(sessionId, running);
  const [open, setOpen] = useState(true);
  if (!all.length) return null;
  // One row per step (worker chat), showing its latest round.
  const list = latestRounds(all);
  const passed = list.filter((d) => d.status === 'passed').length;
  const failed = list.filter((d) => d.status === 'failed').length;
  const active = list.find(isActive);
  const parts = [`${passed} passed`];
  if (failed) parts.push(`${failed} not done`);
  if (active) parts.push('1 working');
  return (
    <View style={styles.panel}>
      <View style={styles.headRow}>
        <Pressable
          onPress={() => setOpen((o) => !o)}
          style={styles.head}
          accessibilityRole="button"
          accessibilityLabel={open ? 'Collapse the steps' : 'Expand the steps'}
        >
          <Icon name="sitemap-outline" size={18} color={m3.primary} />
          <Text style={[type.titleSmall, styles.headTitle]}>Steps</Text>
          <Text style={[type.bodySmall, styles.headSub]} numberOfLines={1}>
            {parts.join(' · ')}
          </Text>
          <Icon name={open ? 'chevron-down' : 'chevron-up'} size={20} color={m3.onSurfaceVariant} />
        </Pressable>
        <Pressable
          onPress={onHide}
          hitSlop={8}
          style={styles.hide}
          accessibilityRole="button"
          accessibilityLabel="Hide the steps panel"
          accessibilityHint="Bring it back with the steps button at the top"
        >
          <Icon name="close" size={18} color={m3.onSurfaceVariant} />
        </Pressable>
      </View>
      {open ? (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.rows}>
          {list.map((d) => (
            <StepRow key={d.id} d={d} n={d.step} />
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

function StepRow({ d, n }: { d: Delegation; n: number }) {
  const icon = statusIcon(d);
  const checksPassed = d.checks.filter((c) => c.passed).length;
  const facts: string[] = [];
  if (d.round > 1) facts.push(`round ${d.round}`);
  if (d.checks.length) facts.push(`${checksPassed}/${d.checks.length} checks`);
  else facts.push(`${d.brief.done_when.length} checks`);
  if (d.verdict) facts.push(d.verdict.verdict === 'pass' ? 'review passed' : `review ${d.verdict.verdict}`);
  if (d.report?.changed_files.length) {
    facts.push(d.report.changed_files.length === 1 ? d.report.changed_files[0] : `${d.report.changed_files.length} files`);
  }
  // A worker chat tidied away after its step passed has no title any more.
  const chat = d.worker_id && d.worker_title !== null ? d.worker_id : null;
  if (!chat && d.worker_id) facts.push('chat deleted');
  return (
    <Pressable
      onPress={() => chat && router.push({ pathname: '/session/[id]', params: { id: chat, title: d.worker_title ?? '' } })}
      disabled={!chat}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: m3.pressed }]}
      accessibilityRole="button"
      accessibilityLabel={`Step ${n}: ${d.brief.goal}. ${phaseLabel(d)}`}
      accessibilityHint={chat ? "Opens the worker's chat" : undefined}
    >
      <View style={styles.rowIcon}>
        {icon ? <Icon name={icon.name} size={20} color={icon.color} /> : <ActivityIndicator size={16} color={m3.primary} />}
      </View>
      <View style={styles.rowText}>
        <Text style={[type.bodyMedium, { color: m3.onSurface }]} numberOfLines={2}>
          {d.brief.goal}
        </Text>
        <Text
          style={[
            type.bodySmall,
            { color: d.status === 'failed' ? m3.error : isActive(d) ? m3.primary : m3.onSurfaceVariant },
          ]}
          numberOfLines={2}
        >
          {phaseLabel(d)}
        </Text>
        <Text style={[type.bodySmall, styles.facts]} numberOfLines={1}>
          {facts.join(' · ')}
        </Text>
      </View>
      {chat ? <Icon name="chevron-right" size={18} color={m3.onSurfaceVariant} /> : null}
    </Pressable>
  );
}

/** At the top of a worker chat: which step it is and how it went. */
export function WorkerBanner({
  sessionId,
  running,
  onHide,
}: {
  sessionId: string;
  running: boolean;
  onHide: () => void;
}) {
  const { parent } = useDelegations(sessionId, running);
  if (!parent) return null;
  const icon = statusIcon(parent);
  return (
    <View style={styles.worker}>
      {icon ? <Icon name={icon.name} size={18} color={icon.color} /> : <Icon name="sitemap-outline" size={18} color={m3.primary} />}
      <View style={styles.rowText}>
        <Text style={[type.labelLarge, { color: m3.onSurface }]}>
          Step {parent.step} from the task leader{parent.round > 1 ? ` · round ${parent.round}` : ''}
        </Text>
        <Text style={[type.bodySmall, { color: m3.onSurfaceVariant }]} numberOfLines={2}>
          {phaseLabel(parent)}
        </Text>
      </View>
      <Pressable
        onPress={() => router.push({ pathname: '/session/[id]', params: { id: parent.leader_id, title: 'Task leader' } })}
        style={styles.workerAction}
        accessibilityRole="button"
        hitSlop={8}
      >
        <Text style={[type.labelLarge, { color: m3.primary }]}>Open leader</Text>
      </Pressable>
      <Pressable onPress={onHide} hitSlop={8} accessibilityRole="button" accessibilityLabel="Hide this banner">
        <Icon name="close" size={18} color={m3.onSurfaceVariant} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    backgroundColor: m3.surfaceContainerLow,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: m3.outlineVariant,
    marginHorizontal: space.md,
    marginBottom: space.xs,
    overflow: 'hidden',
  },
  headRow: { flexDirection: 'row', alignItems: 'center', paddingRight: space.sm },
  head: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.md, minHeight: 44 },
  headTitle: { color: m3.onSurface },
  headSub: { flex: 1, minWidth: 0, color: m3.onSurfaceVariant },
  scroll: { maxHeight: 220 },
  hide: { padding: 6 },
  rows: { paddingBottom: space.xs },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  rowIcon: { width: 22, alignItems: 'center' },
  rowText: { flex: 1, minWidth: 0, gap: 2 },
  facts: { color: m3.onSurfaceVariant },
  worker: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    marginHorizontal: space.md,
    marginBottom: space.xs,
    borderRadius: radius.lg,
    backgroundColor: m3.surfaceContainerHigh,
  },
  workerAction: { paddingHorizontal: space.sm, paddingVertical: space.xs },
});
