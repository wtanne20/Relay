import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  FlatList,
  KeyboardAvoidingView,
  type LayoutChangeEvent,
  Platform,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  AssistantTurn,
  CompactingRow,
  LoadingModelRow,
  noteStart,
  ContinueDivider,
  SummaryDivider,
  UserBubble,
} from '../../components/ChatItems';
import { ApprovalCard } from '../../components/ApprovalCard';
import { LeaderPanel, WorkerBanner, useStepsShown } from '../../components/LeaderPanel';
import { ProgressStrip, QuestionCard } from '../../components/QuestionCard';
import { attachInvertedWheel } from '../../lib/invertedWheel';
import { VoiceMode } from '../../components/VoiceMode';
import { LocationChip, locationLabel, useHere } from '../../components/Location';
import { useAttachments } from '../../components/Attachments';
import { Composer } from '../../components/Composer';
import { ContextMeter, latestContext } from '../../components/ContextMeter';
import { ModelSheet, modelLabel } from '../../components/ModelPicker';
import { m3, radius, space, type } from '../../components/theme';
import { Banner, Icon, IconButton, StatusBadge } from '../../components/ui';
import { ApiError, describeError } from '../../lib/api';
import { useClient } from '../../lib/connection';
import { DownloadProvider } from '../../lib/download';
import { usePageStyle, useWide } from '../../lib/layout';
import { autoRow, useRouting } from '../../lib/routing';
import { emit } from '../../lib/events';
import { gpuFitNotice } from '../../lib/gpuFit';
import {
  type ApprovalDecision,
  CHATS_ID,
  type GpuFit,
  type Message,
  type Project,
  type QueueItem,
  type Session,
} from '../../lib/types';
import { useLeaveChat } from '../../lib/nav';
import { useSessionStream } from '../../lib/useSessionStream';
import { voiceAvailable } from '../../lib/voice';
import { setViewing, watchChat } from '../../lib/watch';

type Item =
  | { key: string; kind: 'user'; message: Message }
  | { key: string; kind: 'turn'; messages: Message[]; latest: boolean }
  | { key: string; kind: 'summary'; message: Message }
  | { key: string; kind: 'continue'; message: Message }
  | { key: string; kind: 'compacting' }
  | { key: string; kind: 'loading' };

export default function ChatScreen() {
  const client = useClient();
  const { id, title: initialTitle, voice } = useLocalSearchParams<{ id: string; title?: string; voice?: string }>();
  const insets = useSafeAreaInsets();
  const stream = useSessionStream(client, id);
  const contextUse = useMemo(() => latestContext(stream.messages), [stream.messages]);
  const wide = useWide();
  const page = usePageStyle();
  const [title, setTitle] = useState(initialTitle ?? 'Session');
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  /** Messages waiting to be sent when the agent is done. */
  const [pending, setPending] = useState<QueueItem[]>([]);
  const pics = useAttachments();
  const [session, setSession] = useState<Session | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [gpuFit, setGpuFit] = useState<GpuFit | null>(null);
  const [fitDismissed, setFitDismissed] = useState(false);
  const [picking, setPicking] = useState(false);
  const canTalk = voiceAvailable();
  const [talking, setTalking] = useState(canTalk && voice === '1');
  const routing = useRouting();

  useEffect(() => {
    if (!client) {
      router.replace('/connect');
      return;
    }
    client
      .session(id)
      .then((s) => {
        setSession(s);
        setTitle(s.title);
        return client.project(s.project_id).then(setProject);
      })
      .catch(() => undefined);
    client
      .model()
      .then((m) => {
        setLoaded(m.default_model || m.model_path || null);
        setGpuFit(m.gpu_fit ?? null);
      })
      .catch(() => undefined);
  }, [client, id]);

  // Relay names new chats after the first reply.
  useEffect(() => {
    if (stream.title) {
      setTitle(stream.title);
      emit('chats');
    }
  }, [stream.title]);

  const plain = session?.project_id === CHATS_ID;
  const leave = useLeaveChat(
    session
      ? { kind: 'project', id: session.project_id, name: session.project_id === CHATS_ID ? 'Chats' : project?.name ?? '' }
      : null,
  );
  const leader = session?.kind === 'leader';
  const worker = session?.kind === 'worker';
  const [stepsShown, toggleSteps] = useStepsShown();
  const here = useHere();
  const where = locationLabel(project?.location, here);

  const running = stream.status === 'running';
  // The model may load only once this chat needs it; check how it fit then.
  useEffect(() => {
    if (!client || !running) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = async () => {
      try {
        const m = await client.model();
        if (!alive) return;
        setGpuFit(m.gpu_fit ?? null);
        if (m.state === 'starting') timer = setTimeout(check, 4000);
      } catch {
        // The model card in Settings shows connection problems.
      }
    };
    check();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [client, running]);
  useEffect(() => {
    if (!running) setStopping(false);
  }, [running]);

  const results = useMemo(() => {
    const map = new Map<string, Message>();
    for (const m of stream.messages) if (m.role === 'tool' && m.tool_call_id) map.set(m.tool_call_id, m);
    return map;
  }, [stream.messages]);

  // Inverted list: newest first.
  const items = useMemo(() => {
    // Consecutive assistant messages (one agent reply) become one turn.
    const out: Item[] = [];
    stream.messages.forEach((m, i) => {
      if (m.role === 'assistant') noteStart(m, stream.messages[i - 1]);
    });
    for (const m of stream.messages) {
      if (m.role === 'user') out.push({ key: `m${m.id}`, kind: 'user', message: m });
      else if (m.role === 'summary') out.push({ key: `s${m.id}`, kind: 'summary', message: m });
      else if (m.role === 'continue') out.push({ key: `c${m.id}`, kind: 'continue', message: m });
      else if (m.role === 'assistant') {
        const prev = out[out.length - 1];
        if (prev?.kind === 'turn') prev.messages.push(m);
        // Keyed by what it answers, so the reply being written keeps its
        // place (and its smooth text) when its first message is saved.
        else out.push({ key: `t${prev?.key ?? 'start'}`, kind: 'turn', messages: [m], latest: false });
      }
    }
    const tail = out[out.length - 1];
    if (tail?.kind === 'turn') tail.latest = true;
    else if (running && !stream.compacting && !stream.loadingModel)
      out.push({ key: `t${tail?.key ?? 'start'}`, kind: 'turn', messages: [], latest: true });
    if (running && stream.compacting) out.push({ key: 'compacting', kind: 'compacting' });
    if (running && stream.loadingModel) out.push({ key: 'loading', kind: 'loading' });
    return out.reverse();
  }, [stream.messages, running, stream.compacting, stream.loadingModel]);

  // Messages waiting for this chat: shown above the composer until they're sent.
  const waiting = pending.length > 0;
  useEffect(() => {
    if (!client || (!running && !waiting)) return;
    let live = true;
    const check = () =>
      client
        .queue()
        .then((q) => {
          if (live) setPending(q.items.filter((i) => i.session_id === id && i.status === 'queued'));
        })
        .catch(() => undefined);
    check();
    const t = setInterval(check, 3000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [client, id, running, waiting]);

  if (!client) return null;

  /** Keeps the message and sends it as soon as the agent is done. */
  const queueMessage = async (text: string) => {
    if (pics.items.length) {
      setSendError('Pictures and files can’t wait in line. Send them when the agent is done.');
      return;
    }
    try {
      const item = await client.enqueue({ session_id: id, prompt: text });
      setPending((cur) => [...cur, item]);
      setInput('');
      setSendError(null);
    } catch (e) {
      setSendError(
        e instanceof ApiError && e.status === 404
          ? 'The agent is still working. Stop it first or wait for it to finish.'
          : describeError(e),
      );
    }
  };

  /**
   * Hands a message to the agent while it works: it reads it after its
   * current step (a model reply or a tool call), and takes it into account
   * from there. If the run is just finishing, the message waits in line.
   */
  const steerMessage = async (text: string) => {
    try {
      const res = await client.steer(id, text);
      stream.setSteering(res.pending);
      setInput('');
      setSendError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) await queueMessage(text);
      else setSendError(describeError(e));
    }
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && !pics.items.length) || sending) return;
    if (running && text) {
      setSending(true);
      // Pictures and files go with a new prompt, so they wait for the next one.
      if (pics.items.length) await queueMessage(text);
      else await steerMessage(text);
      setSending(false);
      return;
    }
    setSending(true);
    setSendError(null);
    try {
      const res = await client.sendPrompt(id, text, pics.images, pics.files);
      stream.applyMessages([res.message]);
      stream.markRunning();
      setInput('');
      pics.clear();
      if (stream.link !== 'live') stream.reconnect();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && /another chat/i.test(e.message)) {
        setSendError(describeError(e));
      } else if (e instanceof ApiError && e.status === 409) {
        stream.setStatus('running');
        if (text) await queueMessage(text);
        else setSendError('The agent is still working. Stop it first or wait for it to finish.');
      } else {
        setSendError(describeError(e));
      }
    } finally {
      setSending(false);
    }
  };

  /** Voice mode: sends what was said, and returns the stored message's id. */
  const sendSpoken = async (text: string): Promise<number | null> => {
    setSendError(null);
    try {
      const res = await client.sendPrompt(id, text, [], [], true);
      stream.applyMessages([res.message]);
      stream.markRunning();
      if (stream.link !== 'live') stream.reconnect();
      return res.message.id;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && !/another chat/i.test(e.message)) stream.setStatus('running');
      setSendError(describeError(e));
      return null;
    }
  };

  const decide = async (decision: ApprovalDecision) => {
    const pending = stream.approval;
    if (!pending) return;
    try {
      await client.answerApproval(id, pending.tool_call_id, decision);
      stream.setApproval(null);
    } catch (e) {
      setSendError(describeError(e));
      if (e instanceof ApiError && e.status === 409) stream.setApproval(null);
    }
  };

  const answerQuestion = async (answer: string) => {
    const q = stream.question;
    if (!q) return;
    try {
      await client.answerQuestion(id, q.id, answer);
      stream.setQuestion(null);
    } catch (e) {
      setSendError(describeError(e));
      if (e instanceof ApiError && e.status === 409) stream.setQuestion(null);
    }
  };

  const stop = async () => {
    setStopping(true);
    try {
      await client.stop(id);
    } catch (e) {
      setSendError(describeError(e));
      setStopping(false);
    }
  };

  const linkLabel = stream.link === 'live' ? null : stream.link === 'connecting' ? 'Connecting…' : 'Offline · retrying';

  const cancelPending = async (item: QueueItem) => {
    setPending((cur) => cur.filter((p) => p.id !== item.id));
    try {
      await client.removeQueued(item.id);
    } catch {
      // Already sent.
    }
  };

  // Keep an eye on this chat in the background while it works (Android
  // without a push service), and don't notify about the chat on screen.
  useEffect(() => {
    if (running && client) watchChat(client, id);
  }, [running, client, id]);
  useEffect(() => {
    setViewing(AppState.currentState === 'active' ? id : null);
    const sub = AppState.addEventListener('change', (st) => setViewing(st === 'active' ? id : null));
    return () => {
      sub.remove();
      setViewing(null);
    };
  }, [id]);

  // Scrolling while the agent writes. The list is inverted, so offset 0 is
  // the bottom: at the bottom, new text pushes older text up and the view
  // follows it. Scrolled up, new text grows below the view; the offset is
  // moved by the same amount so what's being read stays exactly still.
  const list = useRef<FlatList<Item>>(null);
  const offset = useRef(0);
  const contentHeight = useRef(0);
  const viewHeight = useRef(0);
  const oldestKey = useRef<string | undefined>(undefined);
  const detachedRef = useRef(false);
  const [detached, setDetached] = useState(false);
  const setDetachedBoth = useCallback((d: boolean) => {
    if (detachedRef.current === d) return;
    detachedRef.current = d;
    setDetached(d);
  }, []);
  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      offset.current = e.nativeEvent.contentOffset.y;
      // A gap between letting go and catching up again, so hovering around
      // one line doesn't flip the list's "keep my place" mode back and forth
      // mid-scroll (that flip nudges the view on phones).
      if (offset.current > 48) setDetachedBoth(true);
      else if (offset.current < 16) setDetachedBoth(false);
    },
    [setDetachedBoth],
  );
  const oldest = items[items.length - 1]?.key;
  const onContentSizeChange = useCallback(
    (_w: number, h: number) => {
      const grew = h - contentHeight.current;
      contentHeight.current = h;
      // Older messages loading at the top don't move what's in view.
      const olderLoaded = oldestKey.current !== oldest;
      oldestKey.current = oldest;
      // On phones the list keeps its place natively (see
      // maintainVisibleContentPosition below); moving it by hand there lags a
      // frame behind and makes the text flicker.
      if (Platform.OS !== 'web' || !detachedRef.current || grew === 0 || olderLoaded) return;
      // Start from where the list really is: scroll events are throttled, so
      // the last one can be behind a wheel turn, and moving from there would
      // snap the view back against the way you're scrolling.
      const node = scrollNode(list.current);
      const at = node ? node.scrollTop : offset.current;
      const max = Math.max(0, h - viewHeight.current);
      const next = Math.min(max, Math.max(0, at + grew));
      offset.current = next;
      list.current?.scrollToOffset({ offset: next, animated: false });
    },
    [oldest],
  );
  const wheelNode = useRef<HTMLElement | null>(null);
  const detachWheel = useRef<(() => void) | null>(null);
  useEffect(() => () => detachWheel.current?.(), []);
  const onListLayout = useCallback((e: LayoutChangeEvent) => {
    viewHeight.current = e.nativeEvent.layout.height;
    // The browser's own scroll anchoring loses its place when streamed
    // text re-renders; the offset is kept by hand instead.
    if (Platform.OS === 'web') {
      const node = scrollNode(list.current);
      if (node) {
        node.style.overflowAnchor = 'none';
        if (wheelNode.current !== node) {
          detachWheel.current?.();
          wheelNode.current = node;
          detachWheel.current = attachInvertedWheel(node);
        }
      }
    }
  }, []);
  const jumpToLatest = useCallback(() => {
    setDetachedBoth(false);
    list.current?.scrollToOffset({ offset: 0, animated: true });
  }, [setDetachedBoth]);

  return (
    <View style={[styles.flex, { paddingTop: insets.top }]}>
      <View style={[styles.header, wide && styles.headerWide]}>
        {wide ? null : (
          <IconButton
            icon="arrow-left"
            label="Back"
            color={m3.onSurface}
            onPress={leave}
          />
        )}
        <View style={styles.headerText}>
          <Text style={type.titleMedium} numberOfLines={1}>
            {title}
          </Text>
          {project && !plain ? (
            <View style={styles.whereRow}>
              <Text style={[type.bodySmall, styles.whereProject]} numberOfLines={1}>
                {project.name}
              </Text>
              <LocationChip location={project.location} compact />
            </View>
          ) : null}
          {linkLabel ? (
            <Pressable onPress={stream.reconnect} hitSlop={6} accessibilityRole="button" style={styles.linkRow}>
              <Icon name="wifi-off" size={14} color={m3.warning} />
              <Text style={[type.bodySmall, { color: m3.warning }]}>{linkLabel}</Text>
            </Pressable>
          ) : null}
        </View>
        {stream.status !== 'idle' ? <StatusBadge status={stream.status} /> : null}
        {leader || worker ? (
          <IconButton
            icon={stepsShown ? 'sitemap' : 'sitemap-outline'}
            label={stepsShown ? 'Hide the steps' : 'Show the steps'}
            color={stepsShown ? m3.primary : m3.onSurfaceVariant}
            onPress={toggleSteps}
          />
        ) : null}
        {plain ? null : (
          <IconButton
            icon="history"
            label="What the agent did in this chat"
            color={m3.onSurfaceVariant}
            onPress={() => router.push({ pathname: '/activity', params: { session: id, title } })}
          />
        )}
        <View style={{ width: space.sm }} />
      </View>

      <KeyboardAvoidingView style={styles.flex} behavior="padding">
        {items.length === 0 ? (
          // Rendered outside the inverted list: how platforms flip an inverted
          // list's empty component differs (it came out upside down on web).
          <View style={[styles.flex, styles.emptyOuter]}>
            {stream.initialLoaded ? (
              <View style={styles.emptyWrap}>
                <View style={styles.spark}>
                  <Icon name="creation" size={28} color={m3.primary} />
                </View>
                <Text style={[type.headlineMedium, styles.emptyTitle]}>
                  {plain ? 'What would you like to know?' : leader ? 'What needs doing?' : 'What should we work on?'}
                </Text>
                <Text style={[type.bodyLarge, styles.emptyBody]}>
                  {leader
                    ? 'The task leader splits your request into small steps and hands each to a fresh worker chat, so no chat runs out of room. Relay checks every result itself and reviews it against your words before the next step starts.'
                    : plain
                    ? 'A plain chat with your local model. It runs privately on your PC and has no access to your files.'
                    : `The agent reads, edits and runs code in ${project?.name ?? 'this project'}${
                        where ? `, with the files on ${where.brain ? where.text.replace(' (brain)', ', the brain') : where.text}` : ''
                      }.${where && !where.online ? ' That computer is offline right now.' : ''}`}
                </Text>
              </View>
            ) : (
              <ActivityIndicator style={{ margin: space.xl }} color={m3.primary} />
            )}
          </View>
        ) : (
          <DownloadProvider projectId={project?.id ?? null}>
          <View style={styles.flex}>
            <FlatList
              ref={list}
              inverted
              onScroll={onScroll}
              scrollEventThrottle={16}
              onContentSizeChange={onContentSizeChange}
              onLayout={onListLayout}
            // Scrolled up: keep the newest older message where it is, so the
            // reply growing below (index 0, the list is inverted) doesn't move
            // what's being read. At the bottom: none, so new text is followed.
            maintainVisibleContentPosition={
              Platform.OS !== 'web' && detached ? { minIndexForVisible: 1 } : undefined
            }
              data={items}
              extraData={[stream.draft, results, running]}
              keyExtractor={(it) => it.key}
              contentContainerStyle={[styles.list, page]}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
              onEndReached={stream.loadOlder}
              onEndReachedThreshold={0.3}
              ListFooterComponent={
                stream.loadingOlder ? (
                  <ActivityIndicator style={{ margin: space.md }} color={m3.onSurfaceVariant} />
                ) : undefined
              }
              renderItem={({ item }) => {
                if (item.kind === 'user') return <UserBubble message={item.message} />;
                if (item.kind === 'summary') return <SummaryDivider message={item.message} />;
                if (item.kind === 'continue') return <ContinueDivider message={item.message} />;
                if (item.kind === 'compacting') return <CompactingRow />;
                if (item.kind === 'loading') return <LoadingModelRow />;
                return (
                  <AssistantTurn
                    messages={item.messages}
                    results={results}
                    running={running && item.latest}
                    draft={item.latest ? stream.draft : null}
                  />
                );
              }}
            />
            {detached ? (
              <Pressable
                onPress={jumpToLatest}
                style={({ hovered, pressed }: { pressed: boolean; hovered?: boolean }) => [
                  styles.jump,
                  (hovered || pressed) && { backgroundColor: m3.surfaceContainerHighest },
                ]}
                accessibilityRole="button"
                accessibilityLabel="Jump to latest"
              >
                <Icon name="arrow-down" size={16} color={m3.onSurface} />
                <Text style={[type.labelLarge, { color: m3.onSurface }]}>{running ? 'New text' : 'Latest'}</Text>
              </Pressable>
            ) : null}
          </View>
          </DownloadProvider>
        )}

        <View style={page}>
          {leader && stepsShown ? <LeaderPanel sessionId={id} running={running} onHide={toggleSteps} /> : null}
          {worker && stepsShown ? <WorkerBanner sessionId={id} running={running} onHide={toggleSteps} /> : null}
          {stream.linkError && stream.link !== 'live' ? (
            <Banner kind="warning" message={stream.linkError} actionLabel="Retry" onAction={stream.reconnect} />
          ) : null}
          {stream.status === 'error' && stream.taskError ? <Banner message={stream.taskError} /> : null}
          {gpuFit && !fitDismissed ? (
            <Banner
              kind="warning"
              icon="memory"
              message={gpuFitNotice(gpuFit)}
              actionLabel="Dismiss"
              onAction={() => setFitDismissed(true)}
            />
          ) : null}
          {sendError ? <Banner message={sendError} actionLabel="Dismiss" onAction={() => setSendError(null)} /> : null}
          {pics.error ? (
            <Banner kind="warning" message={pics.error} actionLabel="Dismiss" onAction={() => pics.setError(null)} />
          ) : null}
          {stream.approval ? (
            <ApprovalCard
              key={stream.approval.tool_call_id}
              approval={stream.approval}
              onDecide={decide}
            />
          ) : null}
          {stream.question && !stream.approval ? (
            <QuestionCard key={stream.question.id} question={stream.question} onAnswer={answerQuestion} />
          ) : null}
          {running && stream.progress && !stream.question && !stream.approval ? (
            <ProgressStrip {...stream.progress} />
          ) : null}

          {running && stream.steering.length ? (
            <View style={[styles.pending, page]}>
              {stream.steering.map((text, i) => (
                <View key={`steer-${i}`} style={styles.pendingRow}>
                  <Icon name="message-arrow-right-outline" size={16} color={m3.primary} />
                  <View style={styles.pendingText}>
                    <Text style={[type.bodyMedium, { color: m3.onSurface }]} numberOfLines={2}>
                      {text}
                    </Text>
                    <Text style={type.bodySmall}>The agent reads this after its current step</Text>
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {pending.length ? (
            <View style={[styles.pending, page]}>
              {pending.map((p) => (
                <View key={p.id} style={styles.pendingRow}>
                  <Icon name="clock-outline" size={16} color={m3.onSurfaceVariant} />
                  <View style={styles.pendingText}>
                    <Text style={[type.bodyMedium, { color: m3.onSurface }]} numberOfLines={2}>
                      {p.prompt}
                    </Text>
                    <Text style={type.bodySmall}>Sends when the agent is done</Text>
                  </View>
                  <IconButton icon="close" size={18} label="Don't send this message" onPress={() => cancelPending(p)} />
                </View>
              ))}
            </View>
          ) : null}

          <View style={[styles.composerWrap, { paddingBottom: Math.max(insets.bottom, wide ? space.lg : space.sm) }]}>
            <Composer
              value={input}
              onChangeText={setInput}
              onSend={send}
              placeholder={
                stream.approval
                  ? 'Waiting for your answer…'
                  : stream.question
                    ? 'Type your answer…'
                    : running
                    ? plain
                      ? 'Add something while it writes…'
                      : 'Tell the agent something while it works…'
                    : plain
                      ? 'Message Relay'
                      : leader
                        ? 'Tell the task leader what you want done'
                        : 'Message the agent'
              }
              attachments={pics}
              busy={sending}
              model={{
                value: session?.model,
                fallback: project?.model ?? loaded,
                auto: !!routing && !project?.model,
                onPress: () => setPicking(true),
                disabled: !session,
              }}
              onTalk={() => setTalking(true)}
              running={running ? { onStop: stop, stopping } : undefined}
              extraActions={<ContextMeter use={contextUse} />}
              autoFocus={wide}
            />
          </View>
        </View>
      </KeyboardAvoidingView>
      <VoiceMode
        visible={talking}
        onClose={() => setTalking(false)}
        onSend={sendSpoken}
        onStop={stop}
        onDecide={decide}
        status={stream.status}
        messages={stream.messages}
        approval={stream.approval}
        taskError={stream.taskError}
        draftText={stream.draft?.content ?? ''}
        activity={activityLabel(stream, running)}
        plain={plain}
      />
      <ModelSheet
        visible={picking}
        onClose={() => setPicking(false)}
        value={session?.model}
        defaultTitle={
          project?.model && !plain ? 'Same as the project' : routing ? 'Auto' : 'The default model'
        }
        defaultBody={
          project?.model
            ? `${plain ? 'Your default for chats' : project.name}: ${modelLabel(project.model)}`
            : routing
              ? autoRow(routing, loaded).body
              : loaded
                ? `Now: ${modelLabel(loaded)}`
                : 'The model chosen in Settings'
        }
        onPick={async (path) => setSession(await client.setSessionModel(id, path))}
      />
    </View>
  );
}

const TOOL_ACTIVITY: Record<string, string> = {
  run_command: 'Running a command…',
  read_file: 'Reading files…',
  list_dir: 'Looking through files…',
  search_files: 'Searching the code…',
  remember: 'Saving a note…',
  write_file: 'Writing a file…',
  edit_file: 'Editing a file…',
  web_search: 'Searching the web…',
  fetch_url: 'Reading a web page…',
};

/** What the agent is doing now, in a few words (for voice mode). */
// The DOM element that scrolls a list on the web.
function scrollNode(list: FlatList<Item> | null): HTMLElement | null {
  return (list as unknown as { getScrollableNode?: () => HTMLElement | null } | null)?.getScrollableNode?.() ?? null;
}

function activityLabel(stream: ReturnType<typeof useSessionStream>, running: boolean): string | null {
  if (!running) return null;
  if (stream.loadingModel) return 'Loading the model…';
  if (stream.compacting) return 'Tidying up the chat…';
  const writing = stream.draft?.tool_calls?.filter((c) => c.name).pop()?.name;
  if (writing) return TOOL_ACTIVITY[writing] ?? 'Working on it…';
  const last = stream.messages[stream.messages.length - 1];
  // A tool call with no result yet is what's running now.
  if (last?.role === 'assistant' && last.tool_calls?.length) {
    const name = last.tool_calls[last.tool_calls.length - 1].name;
    return TOOL_ACTIVITY[name] ?? 'Working on it…';
  }
  return null;
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: m3.surface },
  header: {
    height: 64,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: space.xs,
    gap: space.xs,
  },
  headerWide: {
    paddingLeft: space.xl,
    paddingRight: space.lg,
    borderBottomWidth: 1,
    borderBottomColor: m3.outlineVariant,
  },
  whereRow: { flexDirection: 'row', alignItems: 'center', gap: space.xs, minWidth: 0 },
  whereProject: { color: m3.onSurfaceVariant, flexShrink: 1 },
  headerText: { flex: 1, minWidth: 0, paddingHorizontal: space.xs },
  linkRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  list: { paddingHorizontal: space.lg, paddingVertical: space.md },
  jump: {
    position: 'absolute',
    bottom: space.md,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 36,
    paddingHorizontal: space.lg,
    borderRadius: 18,
    backgroundColor: m3.surfaceContainerHigh,
    borderWidth: 1,
    borderColor: m3.outlineVariant,
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  emptyOuter: { justifyContent: 'center' },
  emptyWrap: { alignItems: 'center', paddingHorizontal: space.xl, gap: space.md },
  spark: {
    width: 56,
    height: 56,
    borderRadius: 18,
    backgroundColor: m3.surfaceContainerHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyTitle: { textAlign: 'center' },
  emptyBody: { textAlign: 'center', color: m3.onSurfaceVariant },
  composerWrap: { paddingHorizontal: space.md, paddingTop: space.xs },
  pending: { paddingHorizontal: space.lg, gap: space.xs, marginBottom: space.xs },
  pendingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingLeft: space.md,
    paddingVertical: space.xs,
    borderRadius: radius.md,
    backgroundColor: m3.surfaceContainerHigh,
  },
  pendingText: { flex: 1, minWidth: 0 },
});
