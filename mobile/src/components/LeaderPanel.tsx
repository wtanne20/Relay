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
      return `Didn't pass: ${problemText(d)}`;
  }
}

/** Why a step didn't pass, in plain words. */
function problemText(d: Delegation): string {
  if (d.error) return d.error;
  if (d.report?.status === 'blocked') return `The worker got stuck${d.report.summary ? `: ${d.report.summary}` : '.'}`;
  if (d.report?.status === 'partial') return 'The worker only finished part of it.';
  if (!d.report) return 'The worker stopped without reporting back.';
  const bad = d.checks.find((c) => !c.passed);
  if (bad) return `This check didn't pass: ${bad.check}.`;
  if (d.verdict && d.verdict.verdict !== 'pass') {
    return d.verdict.reason ? `The review found a problem: ${d.verdict.reason}` : "The review couldn't confirm it.";
  }
  return 'See the worker chat for why.';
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
  const [askedAt, setAskedAt] = useState<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useCallback(async () => {
    if (!client) return false;
    try {
      const d = await client.delegations(sessionId);
      setList(d.delegations);
      setParent(d.parent);
      setLimit(d.limit);
      setAskedAt(d.asked_at);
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
  return { list, parent, limit, askedAt };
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

/** The facts under a finished step: tries, checks, review, files. */
function factsOf(d: Delegation): string[] {
  const checksPassed = d.checks.filter((c) => c.passed).length;
  const facts: string[] = [];
  if (d.round > 1) facts.push(`passed on try ${d.round}`);
  if (d.checks.length) facts.push(`${checksPassed}/${d.checks.length} checks`);
  // A pass implies the review passed; only an odd review is worth the room.
  if (d.verdict && d.verdict.verdict !== 'pass') facts.push(`review ${d.verdict.verdict}`);
  const f = d.report?.changed_files ?? [];
  if (f.length) facts.push(f.length === 1 ? baseName(f[0]) : `${f.length} files`);
  return facts;
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

/** When a step's latest round began. */
function startOf(d: Delegation): number {
  return Date.parse(d.started_at ?? d.created_at);
}

/**
 * The steps that answer the user's latest ask, and the older ones. A step
 * still to do or still running always counts as current, even if the user
 * wrote again while it ran.
 */
function splitByAsk(list: Delegation[], askedAt: string | undefined) {
  const since = askedAt ? Date.parse(askedAt) : NaN;
  if (Number.isNaN(since)) return { current: list, earlier: [] as Delegation[] };
  const current: Delegation[] = [];
  const earlier: Delegation[] = [];
  for (const d of list) {
    if (d.status === 'planned' || isActive(d) || !(startOf(d) < since)) current.push(d);
    else earlier.push(d);
  }
  return { current, earlier };
}

/** How long the current ask's work has taken: from its first start to now, or to its last finish. */
function useTaskTime(list: Delegation[], on: boolean): number | null {
  const starts = list.filter((d) => d.status !== 'planned').map(startOf).filter((t) => !Number.isNaN(t));
  const first = starts.length ? new Date(Math.min(...starts)).toISOString() : '';
  const elapsed = useElapsed(first, on);
  if (!first) return null;
  if (on) return elapsed;
  const ends = list.map((d) => (d.finished_at ? Date.parse(d.finished_at) : NaN)).filter((t) => !Number.isNaN(t));
  return ends.length ? Math.max(0, Math.round((Math.max(...ends) - Date.parse(first)) / 1000)) : null;
}

const PHASES = ['Working', 'Checks', 'Review'] as const;
function phaseIndex(d: Delegation): number {
  return d.status === 'running' ? 0 : d.status === 'checking' ? 1 : d.status === 'verifying' ? 2 : -1;
}

function openWorker(d: Delegation) {
  if (d.worker_id && d.worker_title !== null) {
    router.push({ pathname: '/session/[id]', params: { id: d.worker_id, title: d.worker_title ?? '' } });
  }
}

/** Up to this many "Up next" lines; the rest are counted. */
const NEXT_SHOWN = 3;

/**
 * A task leader's steps for the user's latest ask, built around what is
 * happening now: a step that didn't pass is pinned at the top with what
 * happens next, the step a worker is on gets a card with its phase, files
 * and time, the steps still to come are short lines, and finished ones fold
 * into a count. Steps from earlier asks fold away at the bottom. Folded, the
 * panel is one line naming what is happening now.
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
  const { list: all, askedAt } = useDelegations(sessionId, running);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [doneOpen, setDoneOpen] = useState<boolean | null>(null);
  const [earlierOpen, setEarlierOpen] = useState(false);
  const { height } = useWindowDimensions();
  // One row per step (worker chat), showing its latest round.
  const { current: list, earlier } = splitByAsk(latestRounds(all), askedAt);
  const active = list.find(isActive);
  // The plan's next step, while the leader writes its brief.
  const next = list.find((d) => d.status === 'planned');
  const busy = !!active || (running && !!next);
  const now = active ?? (running ? next : undefined);
  const time = useTaskTime(list, busy);
  if (!all.length) return null;
  const problems = list.filter((d) => d.status === 'failed');
  const done = list.filter((d) => d.status === 'passed' || d.status === 'stopped');
  const passed = done.filter((d) => d.status === 'passed').length;
  const stopped = done.length - passed;
  const upNext = list.filter((d) => d !== now && (d.status === 'planned' || d.status === 'queued'));
  // Open while work goes on; folded to its summary once everything is settled.
  const open = userOpen ?? (busy || problems.length > 0);
  // Mid-task the finished steps fold into a count; once settled they are the news.
  const showDone = doneOpen ?? !busy;
  const timeText = time !== null ? clock(time) : '';
  let title: string;
  let detail: string;
  if (now) {
    // Counted within this ask, so a long chat doesn't read "Step 14 of 14".
    title = `Step ${list.indexOf(now) + 1} of ${list.length}`;
    detail = timeText ? `${timeText} so far` : '';
  } else if (!list.length) {
    title = 'Steps';
    detail = 'nothing new for your latest message';
  } else if (problems.length) {
    title = `${passed} of ${list.length} done`;
    detail = `${problems.length} didn't pass`;
  } else if (passed === list.length) {
    title = list.length === 1 ? 'Step done' : `All ${list.length} steps done`;
    detail = timeText;
  } else {
    title = `${passed} of ${list.length} done`;
    detail = [upNext.length ? `${upNext.length} to do` : '', stopped ? `${stopped} stopped` : ''].filter(Boolean).join(' · ');
  }
  const headLabel = [title, detail].filter(Boolean).join(', ');
  return (
    <View style={styles.panel}>
      <View style={styles.headRow}>
        <Pressable
          onPress={() => setUserOpen(!open)}
          style={({ hovered }: { pressed: boolean; hovered?: boolean }) => [styles.head, hovered && { backgroundColor: m3.hover }]}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={`Steps: ${headLabel}${open ? '. Collapse' : '. Expand'}`}
        >
          {busy ? (
            <ActivityIndicator size={14} color={m3.primary} />
          ) : problems.length ? (
            <Icon name="alert-circle-outline" size={18} color={m3.error} />
          ) : upNext.length || !list.length ? (
            <Icon name="format-list-checks" size={18} color={m3.onSurfaceVariant} />
          ) : (
            <Icon name="check-circle-outline" size={18} color={m3.success} />
          )}
          <Text style={[type.bodyMedium, styles.headNow]} numberOfLines={1}>
            <Text style={styles.headTitle}>{title}</Text>
            {!open && now ? (
              <Text style={{ color: m3.onSurfaceVariant }}>  {now.brief.goal}</Text>
            ) : detail ? (
              <Text style={{ color: m3.outline }}> · {detail}</Text>
            ) : null}
          </Text>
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
        <ScrollView style={{ maxHeight: Math.max(280, Math.round(height * 0.55)) }} contentContainerStyle={styles.body}>
          {problems.length ? <Problem d={problems[0]} more={problems.length - 1} leaderRunning={running} /> : null}
          {now ? <NowCard d={now} /> : null}
          {upNext.length ? (
            <View>
              <Text style={[type.labelMedium, styles.groupLabel]}>{now ? 'Up next' : 'To do'}</Text>
              {upNext.slice(0, NEXT_SHOWN).map((d) => (
                <View key={d.id} style={styles.nextRow}>
                  <Icon name="circle-outline" size={16} color={m3.outline} />
                  <Text style={[type.bodyMedium, styles.nextText]} numberOfLines={1}>
                    {d.brief.goal}
                  </Text>
                  {d.status === 'queued' ? <Text style={[type.bodySmall, { color: m3.outline }]}>Waiting</Text> : null}
                </View>
              ))}
              {upNext.length > NEXT_SHOWN ? (
                <Text style={[type.bodySmall, styles.more]}>and {upNext.length - NEXT_SHOWN} more</Text>
              ) : null}
            </View>
          ) : null}
          {done.length || earlier.length ? (
            <View style={styles.folds}>
              {done.length ? (
                <FoldButton
                  open={showDone}
                  onToggle={() => setDoneOpen(!showDone)}
                  icon={{ name: 'check-circle', color: m3.success }}
                  label={[passed ? `${passed} done` : '', stopped ? `${stopped} stopped` : ''].filter(Boolean).join(' · ')}
                />
              ) : null}
              {earlier.length ? (
                <FoldButton
                  open={earlierOpen}
                  onToggle={() => setEarlierOpen(!earlierOpen)}
                  icon={{ name: 'history', color: m3.outline }}
                  label={`Earlier · ${earlier.length}`}
                />
              ) : null}
            </View>
          ) : null}
          {showDone && done.length ? (
            <View style={styles.foldBody}>
              {done.map((d) => (
                <StepRow key={d.id} d={d} />
              ))}
            </View>
          ) : null}
          {earlierOpen && earlier.length ? (
            <View style={styles.foldBody}>
              <Text style={[type.labelMedium, styles.groupLabel]}>Before your latest message</Text>
              {earlier.map((d) => (
                <StepRow key={d.id} d={d} />
              ))}
            </View>
          ) : null}
        </ScrollView>
      ) : null}
    </View>
  );
}

/** A step that didn't pass, in plain words, with what happens next and a way into its chat. */
function Problem({ d, more, leaderRunning }: { d: Delegation; more: number; leaderRunning: boolean }) {
  const chat = d.worker_id && d.worker_title !== null;
  const after = leaderRunning
    ? 'The task leader is deciding what to do about it.'
    : 'Ask the task leader to try it again, or open the worker to see why.';
  return (
    <View style={styles.problem} accessibilityRole="alert">
      <Icon name="alert-circle-outline" size={18} color={m3.onErrorContainer} />
      <View style={styles.problemText}>
        <Text style={[type.bodyMedium, styles.problemTitle]} numberOfLines={2}>
          Didn't pass: {d.brief.goal}
        </Text>
        <Text style={[type.bodySmall, { color: m3.onErrorContainer }]} numberOfLines={3}>
          {problemText(d)}
          {more > 0 ? ` ${more} more step${more === 1 ? '' : 's'} didn't pass either.` : ''}
        </Text>
        <Text style={[type.bodySmall, { color: m3.onErrorContainer, opacity: 0.85 }]}>{after}</Text>
      </View>
      {chat ? (
        <Pressable
          onPress={() => openWorker(d)}
          hitSlop={8}
          style={({ hovered }: { pressed: boolean; hovered?: boolean }) => [styles.problemOpen, hovered && { backgroundColor: m3.hover }]}
          accessibilityRole="button"
          accessibilityLabel="Open the worker chat for this step"
        >
          <Text style={[type.labelLarge, { color: m3.onErrorContainer }]}>Open</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** The step being worked on now: its goal, phase, files and time. */
function NowCard({ d }: { d: Delegation }) {
  const working = isActive(d) && d.status !== 'queued';
  const elapsed = useElapsed(d.started_at ?? d.created_at, working);
  const phase = phaseIndex(d);
  const chat = d.worker_id && d.worker_title !== null;
  const files = d.brief.files.map(baseName);
  const label =
    d.status === 'planned'
      ? 'Next · the task leader is writing its brief'
      : d.status === 'queued'
        ? 'Now · waiting for a free worker'
        : `Now · ${clock(elapsed)}${d.round > 1 ? ` · try ${d.round}` : ''}`;
  return (
    <View style={styles.now}>
      <View style={styles.nowLabel}>
        <ActivityIndicator size={10} color={m3.primary} />
        <Text style={[type.labelMedium, styles.nowLabelText]} numberOfLines={1}>
          {label}
        </Text>
        {chat ? (
          <Pressable
            onPress={() => openWorker(d)}
            style={({ hovered }: { pressed: boolean; hovered?: boolean }) => [styles.watch, hovered && { backgroundColor: m3.hover }]}
            accessibilityRole="button"
            accessibilityHint="Opens the worker's chat"
          >
            <Text style={[type.labelLarge, { color: m3.primary }]}>Watch</Text>
            <Icon name="chevron-right" size={16} color={m3.primary} />
          </Pressable>
        ) : null}
      </View>
      <Text style={[type.bodyLarge, styles.nowGoal]} numberOfLines={3}>
        {d.brief.goal}
      </Text>
      {phase >= 0 ? (
        <View style={styles.phases} accessibilityLabel={`${phaseLabel(d)}, part ${phase + 1} of 3`}>
          {PHASES.map((p, i) => (
            <View key={p} style={styles.phase}>
              <View
                style={[
                  styles.phaseBar,
                  { backgroundColor: i < phase ? m3.success : i === phase ? m3.primary : m3.surfaceContainerHighest },
                  i === phase && { opacity: 0.7 },
                ]}
              />
              <Text
                style={[
                  type.labelMedium,
                  { color: i < phase ? m3.success : i === phase ? m3.primary : m3.outline },
                  i === phase && { fontWeight: '600' },
                ]}
              >
                {p}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {files.length ? (
        <View style={styles.chips}>
          {files.slice(0, 3).map((f, i) => (
            <Text key={`${f}-${i}`} style={[type.labelMedium, styles.chip]} numberOfLines={1}>
              {f}
            </Text>
          ))}
          {files.length > 3 ? <Text style={[type.labelMedium, styles.chipMore]}>+{files.length - 3}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

/** A count that opens its list below: "3 done", "Earlier · 5". */
function FoldButton({
  open,
  onToggle,
  icon,
  label,
}: {
  open: boolean;
  onToggle: () => void;
  icon: { name: IconName; color: string };
  label: string;
}) {
  return (
    <Pressable
      onPress={onToggle}
      style={({ hovered }: { pressed: boolean; hovered?: boolean }) => [
        styles.foldHead,
        open && { backgroundColor: m3.surfaceContainerHigh },
        hovered && { backgroundColor: m3.hover },
      ]}
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`${label}. ${open ? 'Hide' : 'Show'} them`}
    >
      <Icon name={icon.name} size={16} color={icon.color} />
      <Text style={[type.bodyMedium, styles.nextText]} numberOfLines={1}>
        {label}
      </Text>
      <Icon name={open ? 'chevron-up' : 'chevron-down'} size={16} color={m3.outline} />
    </Pressable>
  );
}

/** A finished (or earlier) step: one line, its facts under it, tap to open its chat. */
function StepRow({ d }: { d: Delegation }) {
  // On a phone the whole row is the button; the arrow only takes room from the text.
  const wide = useWindowDimensions().width >= 600;
  const icon = statusIcon(d);
  // A worker chat tidied away after its step passed has no title any more.
  const chat = d.worker_id && d.worker_title !== null ? d.worker_id : null;
  const facts = d.status === 'passed' ? factsOf(d) : [d.status === 'failed' ? `Didn't pass: ${problemText(d)}` : phaseLabel(d)];
  if (!chat && d.worker_id) facts.push('chat put away');
  return (
    <Pressable
      onPress={() => openWorker(d)}
      disabled={!chat}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        styles.row,
        (hovered || pressed) && chat ? { backgroundColor: pressed ? m3.pressed : m3.hover } : null,
      ]}
      accessibilityRole="button"
      accessibilityLabel={`Step ${d.step}: ${d.brief.goal}. ${facts.join(', ')}`}
      accessibilityHint={chat ? "Opens the worker's chat" : undefined}
    >
      {({ hovered }: { pressed: boolean; hovered?: boolean }) => (
        <>
          <View style={styles.rowIcon}>
            {icon ? <Icon name={icon.name} size={16} color={icon.color} /> : <ActivityIndicator size={12} color={m3.primary} />}
          </View>
          <View style={styles.rowText}>
            <Text style={[type.bodyMedium, { color: m3.onSurfaceVariant }]} numberOfLines={1}>
              {d.brief.goal}
            </Text>
            {facts.length ? (
              <Text style={[type.bodySmall, { color: d.status === 'failed' ? m3.error : m3.outline }]} numberOfLines={1}>
                {facts.join(' · ')}
              </Text>
            ) : null}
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
  hide: { padding: 6 },
  body: { paddingHorizontal: space.sm, paddingBottom: space.sm, gap: space.sm },
  problem: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: space.sm + 2,
    backgroundColor: m3.errorContainer,
    borderRadius: radius.md + 2,
    paddingVertical: space.sm + 2,
    paddingHorizontal: space.md,
  },
  problemText: { flex: 1, minWidth: 0, gap: 2 },
  problemTitle: { color: m3.onErrorContainer, fontWeight: '600' },
  problemOpen: { paddingHorizontal: space.sm, paddingVertical: 2, borderRadius: radius.pill },
  now: {
    backgroundColor: m3.surfaceContainer,
    borderWidth: 1,
    borderColor: m3.primaryBorder,
    borderRadius: radius.lg,
    padding: space.md + 2,
    gap: space.sm + 2,
  },
  nowLabel: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 24 },
  nowLabelText: { flex: 1, minWidth: 0, color: m3.primary },
  nowGoal: { color: m3.onSurface, fontWeight: '500' },
  phases: { flexDirection: 'row', gap: 4 },
  phase: { flex: 1, gap: 5 },
  phaseBar: { height: 4, borderRadius: 2 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: {
    color: m3.onSurfaceVariant,
    backgroundColor: m3.surfaceContainerHigh,
    borderRadius: radius.sm,
    paddingHorizontal: space.sm,
    paddingVertical: 4,
    maxWidth: 180,
  },
  chipMore: { color: m3.outline, paddingVertical: 4 },
  watch: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    minHeight: 32,
    paddingLeft: space.sm,
    paddingRight: space.xs,
    marginVertical: -4,
    marginRight: -space.xs,
    borderRadius: radius.pill,
  },
  groupLabel: { color: m3.outline, paddingHorizontal: space.sm, paddingTop: space.xs, paddingBottom: 2 },
  nextRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm + 2, paddingHorizontal: space.sm, paddingVertical: 6 },
  nextText: { flex: 1, minWidth: 0, color: m3.onSurfaceVariant },
  more: { color: m3.outline, paddingLeft: space.sm + 26, paddingBottom: 2 },
  folds: { flexDirection: 'row', gap: space.sm },
  foldHead: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.md,
    minHeight: 44,
    borderRadius: radius.md,
    backgroundColor: m3.surfaceContainer,
  },
  foldBody: { backgroundColor: m3.surfaceContainer, borderRadius: radius.md, padding: space.xs },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.sm,
    paddingVertical: 6,
    borderRadius: radius.sm,
  },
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
