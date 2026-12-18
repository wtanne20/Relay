import { router } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { useClient } from '../lib/connection';
import { loadFlag, saveFlag } from '../lib/storage';
import type { Delegation, DelegationStatus } from '../lib/types';
import { trayFrame } from './QuestionCard';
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
    case 'planned':
      return 'To do';
    case 'queued':
      return 'Waiting';
    case 'running':
      return 'Working';
    case 'checking':
      return 'Running checks';
    case 'verifying':
      return 'Reviewing';
    case 'passed':
      return 'Passed';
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
    case 'planned':
    case 'queued':
      return { name: 'circle-outline', color: m3.outline };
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

/** Seconds since a time, ticking once a second while `on`. */
function useElapsed(since: string, on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  const t = Date.parse(since);
  return Number.isNaN(t) ? 0 : Math.max(0, Math.floor((now - t) / 1000));
}

/** "42s", "3m 07s", "1h 04m". */
function clock(s: number): string {
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** The facts under a finished step: round, checks, review, files. */
function factsOf(d: Delegation): string[] {
  const checksPassed = d.checks.filter((c) => c.passed).length;
  const facts: string[] = [];
  if (d.round > 1) facts.push(`round ${d.round}`);
  if (d.checks.length) facts.push(`${checksPassed}/${d.checks.length} checks`);
  // A pass implies the review passed; only an odd review is worth the room.
  if (d.verdict && d.verdict.verdict !== 'pass') facts.push(`review ${d.verdict.verdict}`);
  if (d.report?.changed_files.length) {
    const f = d.report.changed_files;
    facts.push(f.length === 1 ? (f[0].split(/[\\/]/).pop() ?? f[0]) : `${f.length} files`);
  }
  return facts;
}

/**
 * A task leader's steps, like a to-do list: one line per step with a tick,
 * a spinner or an empty circle, the step a worker is on highlighted with
 * how long it has been going, and a thin bar for how far along the whole
 * task is. Folded, it is one line naming what is happening now.
 */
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
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  if (!all.length) return null;
  // One row per step (worker chat), showing its latest round.
  const list = latestRounds(all);
  const passed = list.filter((d) => d.status === 'passed').length;
  const failed = list.filter((d) => d.status === 'failed').length;
  const active = list.find(isActive);
  // The plan's next step while the leader writes its brief.
  const next = list.find((d) => d.status === 'planned');
  const busy = !!active || (running && !!next);
  // Open while work goes on; folded to its summary once everything is settled.
  const open = userOpen ?? busy;
  const summary = [`${passed} of ${list.length} done`];
  if (failed) summary.push(`${failed} not done`);
  return (
    <View style={styles.panel}>
      <View style={styles.headRow}>
        <Pressable
          onPress={() => setUserOpen(!open)}
          style={({ hovered }: { pressed: boolean; hovered?: boolean }) => [styles.head, hovered && { backgroundColor: m3.hover }]}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={`Steps: ${summary.join(', ')}${open ? '. Collapse' : '. Expand'}`}
        >
          {busy ? (
            <ActivityIndicator size={14} color={m3.primary} />
          ) : next ? (
            <Icon name="format-list-checks" size={18} color={m3.onSurfaceVariant} />
          ) : (
            <Icon
              name={failed ? 'alert-circle-outline' : 'check-circle-outline'}
              size={18}
              color={failed ? m3.error : m3.success}
            />
          )}
          {!open && busy ? (
            <Text style={[type.bodyMedium, styles.headNow]} numberOfLines={1}>
              <Text style={{ color: m3.primary }}>
                Step {(active ?? next)!.step} of {list.length} ·{' '}
              </Text>
              {(active ?? next)!.brief.goal}
            </Text>
          ) : (
            <Text style={[type.bodyMedium, styles.headNow]} numberOfLines={1}>
              <Text style={styles.headTitle}>Steps</Text>
              <Text style={{ color: m3.onSurfaceVariant }}>  {summary.join(' · ')}</Text>
            </Text>
          )}
          <Segments list={list} />
          <Icon name={open ? 'chevron-down' : 'chevron-up'} size={18} color={m3.onSurfaceVariant} />
        </Pressable>
        <Pressable
          onPress={onHide}
          hitSlop={8}
          style={styles.hide}
          accessibilityRole="button"
          accessibilityLabel="Hide the steps panel"
          accessibilityHint="Bring it back with the steps button at the top"
        >
          <Icon name="close" size={16} color={m3.outline} />
        </Pressable>
      </View>
      {open ? (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.rows}>
          {list.map((d) => (
            <StepRow key={d.id} d={d} />
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

const SEG_W = 14;
/** Past this many steps one bar each gets too thin to read, so a run of steps that went the same way shares one bar. */
const SEG_MAX_BARS = 30;

function segColor(d: Delegation) {
  return d.status === 'passed'
    ? m3.success
    : d.status === 'failed'
      ? m3.error
      : isActive(d) && d.status !== 'queued'
        ? m3.primary
        : m3.surfaceContainerHighest;
}

/**
 * One short bar per step, coloured by how it went. The bars narrow to fit when there are many steps
 * (never more than 40% of the header, so the title keeps its room), and on a very large job runs of
 * same-coloured steps merge into one bar sized by how many steps it holds.
 */
function Segments({ list }: { list: Delegation[] }) {
  const n = list.length;
  const gap = n <= 12 ? 3 : n <= 20 ? 2 : 1;
  let bars: { key: string; color: string; weight: number }[] = list.map((d) => ({ key: d.id, color: segColor(d), weight: 1 }));
  if (n > SEG_MAX_BARS) {
    const runs: typeof bars = [];
    for (const b of bars) {
      const last = runs[runs.length - 1];
      if (last && last.color === b.color) last.weight++;
      else runs.push({ ...b });
    }
    bars = runs;
  }
  return (
    <View
      style={[styles.segments, { gap, width: n * SEG_W + (bars.length - 1) * gap }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {bars.map((b) => (
        <View
          key={b.key}
          style={[styles.segment, { flexGrow: b.weight, flexShrink: b.weight, maxWidth: b.weight * SEG_W, backgroundColor: b.color }]}
        />
      ))}
    </View>
  );
}

function StepRow({ d }: { d: Delegation }) {
  // On a phone the whole row is the button; the arrow only takes room from the text.
  const wide = useWindowDimensions().width >= 600;
  const icon = statusIcon(d);
  const working = isActive(d) && d.status !== 'queued';
  const elapsed = useElapsed(d.started_at ?? d.created_at, working);
  const settled = d.status === 'passed' || d.status === 'stopped';
  // A worker chat tidied away after its step passed has no title any more.
  const chat = d.worker_id && d.worker_title !== null ? d.worker_id : null;
  const facts = factsOf(d);
  if (!chat && d.worker_id) facts.push('chat put away');
  // Status first, so a cut-off line still says what is happening.
  const sub = [working ? `${phaseLabel(d)} ${clock(elapsed)}` : phaseLabel(d), ...(d.status === 'passed' ? facts : [])].join(
    ' · ',
  );
  return (
    <Pressable
      onPress={() => chat && router.push({ pathname: '/session/[id]', params: { id: chat, title: d.worker_title ?? '' } })}
      disabled={!chat}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        styles.row,
        working && styles.rowActive,
        (hovered || pressed) && chat ? { backgroundColor: pressed ? m3.pressed : m3.hover } : null,
      ]}
      accessibilityRole="button"
      accessibilityLabel={`Step ${d.step}: ${d.brief.goal}. ${phaseLabel(d)}`}
      accessibilityHint={chat ? "Opens the worker's chat" : undefined}
    >
      {({ hovered }: { pressed: boolean; hovered?: boolean }) => (
        <>
          <View style={styles.rowIcon}>
            {icon ? <Icon name={icon.name} size={18} color={icon.color} /> : <ActivityIndicator size={14} color={m3.primary} />}
          </View>
          <View style={styles.rowText}>
            <Text style={[type.bodyMedium, { color: settled ? m3.onSurfaceVariant : m3.onSurface }]} numberOfLines={2}>
              {d.brief.goal}
            </Text>
            <Text
              style={[
                type.bodySmall,
                { color: d.status === 'failed' ? m3.error : working ? m3.primary : m3.outline },
              ]}
              numberOfLines={d.status === 'failed' ? 2 : 1}
            >
              {sub}
            </Text>
          </View>
          {chat && wide ? <Icon name="chevron-right" size={18} color={hovered ? m3.onSurfaceVariant : m3.outline} /> : null}
        </>
      )}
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
      <View style={styles.rowIcon}>
        {icon ? <Icon name={icon.name} size={18} color={icon.color} /> : <ActivityIndicator size={14} color={m3.primary} />}
      </View>
      <Text style={[type.bodyMedium, styles.headNow]} numberOfLines={1}>
        <Text style={styles.headTitle}>
          Step {parent.step}
          {parent.round > 1 ? ` · round ${parent.round}` : ''}
        </Text>
        <Text style={{ color: parent.status === 'failed' ? m3.error : m3.onSurfaceVariant }}>  {phaseLabel(parent)}</Text>
      </Text>
      <Pressable
        onPress={() => router.push({ pathname: '/session/[id]', params: { id: parent.leader_id, title: 'Task leader' } })}
        style={({ hovered }: { pressed: boolean; hovered?: boolean }) => [styles.workerAction, hovered && { backgroundColor: m3.hover }]}
        accessibilityRole="button"
        hitSlop={8}
      >
        <Text style={[type.labelLarge, { color: m3.primary }]}>Task leader</Text>
        <Icon name="arrow-top-right" size={14} color={m3.primary} />
      </Pressable>
      <Pressable onPress={onHide} hitSlop={8} accessibilityRole="button" accessibilityLabel="Hide this banner">
        <Icon name="close" size={16} color={m3.outline} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { ...trayFrame, overflow: 'hidden' },
  headRow: { flexDirection: 'row', alignItems: 'center', paddingRight: space.sm },
  head: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingLeft: space.md + 2,
    paddingRight: space.sm,
    minHeight: 44,
  },
  headTitle: { color: m3.onSurface, fontWeight: '500' },
  headNow: { flex: 1, minWidth: 0, color: m3.onSurface },
  segments: { flexDirection: 'row', flexShrink: 1, maxWidth: '40%', overflow: 'hidden' },
  segment: { flexBasis: 0, minWidth: 2, height: 4, borderRadius: 2 },
  scroll: { maxHeight: 280 },
  hide: { padding: 6 },
  rows: { paddingHorizontal: space.xs, paddingBottom: space.xs },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.sm + 2,
    paddingVertical: 6,
    borderRadius: radius.md,
  },
  rowActive: { backgroundColor: m3.surfaceContainer },
  rowIcon: { width: 22, alignItems: 'center' },
  rowText: { flex: 1, minWidth: 0, gap: 1 },
  worker: {
    ...trayFrame,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingLeft: space.md,
    paddingRight: space.md,
    minHeight: 44,
  },
  workerAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
    borderRadius: radius.pill,
  },
});
