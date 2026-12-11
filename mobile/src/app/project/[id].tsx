import { Stack, router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { LocationChip } from '../../components/Location';
import { ModelChip, ModelSheet, modelLabel } from '../../components/ModelPicker';
import { ProjectFiles } from '../../components/ProjectFiles';
import { Sheet } from '../../components/Sheet';
import { Spinner } from '../../components/Spinner';
import { m3, radius, space, type } from '../../components/theme';
import { Banner, Button, EmptyState, Fab, Field, IconButton, Icon, StatusBadge } from '../../components/ui';
import { emit } from '../../lib/events';
import { alert } from '../../components/Dialogs';
import { describeError } from '../../lib/api';
import { usePageStyle } from '../../lib/layout';
import { useClient } from '../../lib/connection';
import { relativeTime } from '../../lib/format';
import { autoRow, useRouting } from '../../lib/routing';
import { CHATS_ID, runningTaskNames, workingLabel, type Project, type Session } from '../../lib/types';

const POLL_MS = 5000;

export default function SessionsScreen() {
  const page = usePageStyle();
  const client = useClient();
  const { id, name } = useLocalSearchParams<{ id: string; name?: string }>();
  const insets = useSafeAreaInsets();
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<Session | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const routing = useRouting();
  const [picking, setPicking] = useState(false);
  /** Chats picked with a long press, to archive or delete together. */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [acting, setActing] = useState(false);
  /** Picking chats, even before the first one is ticked. */
  const [selectMode, setSelectMode] = useState(false);
  const plain = id === CHATS_ID;

  useEffect(() => {
    if (!client || !id) return;
    client
      .project(id)
      .then(setProject)
      .catch(() => undefined);
    client
      .model()
      .then((m) => setLoaded(m.default_model || m.model_path || null))
      .catch(() => undefined);
  }, [client, id, plain]);
  const [, setTick] = useState(0);
  /** Running task names by chat, so a busy chat says which task it is. */
  const [taskNames, setTaskNames] = useState<Record<string, string>>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    if (!client || !id) return;
    try {
      const list = await client.sessions(id);
      setSessions(list);
      setError(null);
      if (list.some((s) => s.status === 'running')) {
        client
          .queue()
          .then((q) => setTaskNames(runningTaskNames(q)))
          .catch(() => undefined);
      }
    } catch (e) {
      setError(describeError(e));
    }
  }, [client, id]);

  // Poll while focused so status badges stay current.
  useFocusEffect(
    useCallback(() => {
      let alive = true;
      const loop = async () => {
        await load();
        setTick((t) => t + 1);
        if (alive) timer.current = setTimeout(loop, POLL_MS);
      };
      loop();
      return () => {
        alive = false;
        if (timer.current) clearTimeout(timer.current);
      };
    }, [load]),
  );

  useEffect(() => {
    if (!client) router.replace('/connect');
  }, [client]);

  if (!client) return null;

  const newSession = async () => {
    setCreating(true);
    try {
      const s = await client.createSession(id);
      emit('chats');
      router.push({ pathname: '/session/[id]', params: { id: s.id, title: s.title } });
    } catch (e) {
      alert('Could not start a chat', describeError(e));
    } finally {
      setCreating(false);
    }
  };

  const leaders = (sessions ?? []).filter((s) => s.kind === 'leader');
  const newLeader = async () => {
    setCreating(true);
    try {
      const s = await client.createSession(id, undefined, 'leader');
      emit('chats');
      router.push({ pathname: '/session/[id]', params: { id: s.id, title: s.title } });
    } catch (e) {
      alert('Could not start a task leader', describeError(e));
    } finally {
      setCreating(false);
    }
  };

  const selecting = selectMode || selected.size > 0;
  const endSelecting = () => {
    setSelectMode(false);
    setSelected(new Set());
  };
  const toggle = (sid: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(sid)) next.delete(sid);
      else next.add(sid);
      return next;
    });
  const all = sessions ?? [];
  const allPicked = all.length > 0 && all.every((s) => selected.has(s.id));
  const selectAll = () => setSelected(allPicked ? new Set() : new Set(all.map((s) => s.id)));
  const count = (n: number) => `${n} chat${n === 1 ? '' : 's'}`;
  /** Runs `act` on every selected chat, then reports any that failed. */
  const bulk = async (verb: string, ids: string[], act: (sid: string) => Promise<unknown>) => {
    setActing(true);
    const results = await Promise.allSettled(ids.map(act));
    setActing(false);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    const gone = new Set(ids.filter((_, i) => results[i].status === 'fulfilled'));
    endSelecting();
    setSessions((list) => list?.filter((x) => !gone.has(x.id)) ?? null);
    emit('chats');
    load();
    if (failed.length) {
      alert(`Could not ${verb} ${failed.length} of them`, describeError(failed[0].reason));
    }
  };
  const archiveSelected = () => bulk('archive', [...selected], (sid) => client.archiveSession(sid, true));
  const deleteSelected = () => {
    // A chat that is still working can't be deleted: it is left alone.
    const ids = all.filter((s) => selected.has(s.id) && s.status !== 'running').map((s) => s.id);
    const running = selected.size - ids.length;
    if (!ids.length) {
      alert('Stop these chats first', 'Chats that are still working can’t be deleted.');
      return;
    }
    alert(
      `Delete ${count(ids.length)}?`,
      `Their messages are removed from Relay for good. Files on your PC are not touched.${
        running ? ` ${count(running)} still working ${running === 1 ? 'is' : 'are'} left alone.` : ''
      }`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => bulk('delete', ids, (sid) => client.deleteSession(sid)) },
      ],
    );
  };

  const actions = (s: Session) => {
    alert(s.title, undefined, [
      { text: 'Select', onPress: () => toggle(s.id) },
      { text: 'Rename', onPress: () => setRenaming(s) },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () =>
          alert('Delete this chat?', 'Its messages are removed from Relay. Files on your PC are not touched.', [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Delete',
              style: 'destructive',
              onPress: async () => {
                try {
                  await client.deleteSession(s.id);
                  emit('chats');
                  setSessions((list) => list?.filter((x) => x.id !== s.id) ?? null);
                } catch (e) {
                  alert('Could not delete', describeError(e));
                }
              },
            },
          ]),
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  return (
    <View style={styles.flex}>
      <Stack.Screen
        options={{
          title: plain ? 'Chats' : (name ?? project?.name ?? 'Chats'),
          headerRight: () => (
            <IconButton
              icon="text-box-edit-outline"
              label="Project instructions"
              onPress={() => router.push({ pathname: '/project/instructions', params: { id } })}
            />
          ),
        }}
      />
      {error ? <Banner message={error} actionLabel="Retry" onAction={load} /> : null}
      <FlatList
        data={sessions ?? []}
        keyExtractor={(s) => s.id}
        extraData={selected}
        contentContainerStyle={[styles.list, page, { paddingBottom: insets.bottom + 112 }]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true);
              await load();
              setRefreshing(false);
            }}
            tintColor={m3.onSurfaceVariant}
          />
        }
        ListHeaderComponent={
          <View>
            <View style={styles.modelRow}>
              <Text style={[type.bodyMedium, styles.modelLabel]}>
                {plain ? 'Model for new chats' : 'Model for this project'}
              </Text>
              <ModelChip model={project?.model} fallback={loaded} auto={!!routing} onPress={() => setPicking(true)} />
            </View>
            {!plain && project ? (
              <View style={styles.whereRow}>
                <LocationChip location={project.location} onPress={() => router.push('/devices')} />
                <Text style={[type.bodySmall, styles.wherePath]} numberOfLines={1} ellipsizeMode="middle">
                  {project.path}
                </Text>
              </View>
            ) : null}
            {!plain && project ? <ProjectFiles project={project} onChange={setProject} /> : null}
            {!plain && project ? (
              <View style={styles.leaderCard}>
                <View style={styles.leaderIcon}>
                  <Icon name="sitemap-outline" size={22} color={m3.primary} />
                </View>
                <View style={styles.grow}>
                  <Text style={[type.titleSmall, { color: m3.onSurface }]}>Task leader</Text>
                  <Text style={[type.bodySmall, styles.leaderBody]}>
                    For bigger jobs: it splits the work into small steps, hands each to a fresh worker chat and checks
                    every result before the next one.
                  </Text>
                </View>
                {leaders.length ? (
                  <Button
                    title="Open"
                    variant="tonal"
                    onPress={() =>
                      router.push({ pathname: '/session/[id]', params: { id: leaders[0].id, title: leaders[0].title } })
                    }
                  />
                ) : (
                  <Button title="Start" variant="tonal" onPress={newLeader} loading={creating} />
                )}
              </View>
            ) : null}
            {sessions && sessions.length > 0 ? (
              <View style={styles.sectionRow}>
                <Text style={[type.titleSmall, styles.section, styles.grow]}>Recent chats</Text>
                {selecting ? (
                  <Button title={allPicked ? 'Select none' : 'Select all'} variant="text" onPress={selectAll} />
                ) : (
                  <Button title="Select" variant="text" onPress={() => setSelectMode(true)} />
                )}
              </View>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          sessions === null ? (
            error ? undefined : (
              <ActivityIndicator style={{ marginTop: space.xl }} color={m3.primary} />
            )
          ) : (
            <EmptyState
              icon="chat-plus-outline"
              title="Start a chat"
              body={
                plain
                  ? 'Ask anything. Plain chats run on your PC and have no access to your files.'
                  : 'Ask the agent to fix a bug, add a feature or explain the code in this project.'
              }
            />
          )
        }
        renderItem={({ item, index }) => {
          const first = index === 0;
          const last = index === (sessions?.length ?? 0) - 1;
          const working = item.status === 'running';
          const sub = working
            ? item.kind === 'leader'
              ? 'Leading…'
              : workingLabel(taskNames[item.id])
            : item.kind === 'worker' && item.status === 'idle'
              ? 'Waiting its turn'
            : item.status === 'error' && item.error
              ? item.error
              : relativeTime(item.updated_at);
          const picked = selected.has(item.id);
          return (
            <View style={[styles.itemWrap, first && styles.itemFirst, last && styles.itemLast]}>
              <View style={[styles.rowOuter, picked && styles.picked]}>
                <Pressable
                  onPress={() =>
                    selecting
                      ? toggle(item.id)
                      : router.push({ pathname: '/session/[id]', params: { id: item.id, title: item.title } })
                  }
                  onLongPress={() => toggle(item.id)}
                  style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
                  accessibilityRole={selecting ? 'checkbox' : 'button'}
                  accessibilityState={selecting ? { checked: picked } : undefined}
                  accessibilityLabel={item.title}
                  accessibilityHint={selecting ? undefined : 'Opens the chat. Press and hold to select.'}
                >
                  {selecting ? (
                    <Icon
                      name={picked ? 'check-circle' : 'circle-outline'}
                      size={20}
                      color={picked ? m3.primary : m3.onSurfaceVariant}
                    />
                  ) : item.kind ? (
                    <Icon
                      name={item.kind === 'leader' ? 'sitemap-outline' : 'subdirectory-arrow-right'}
                      size={18}
                      color={item.kind === 'leader' ? m3.primary : m3.onSurfaceVariant}
                    />
                  ) : null}
                  <View style={styles.grow}>
                    <Text style={type.bodyLarge} numberOfLines={1}>
                      {item.title}
                    </Text>
                    <Text style={[type.bodyMedium, working && styles.working]} numberOfLines={1}>
                      {sub}
                    </Text>
                  </View>
                  {working ? <Spinner size={18} /> : null}
                  {item.status !== 'idle' && !working ? <StatusBadge status={item.status} /> : null}
                </Pressable>
                {selecting ? null : (
                  <IconButton
                    icon="dots-vertical"
                    label={`More actions for ${item.title}`}
                    onPress={() => actions(item)}
                  />
                )}
              </View>
              {!last ? <View style={styles.divider} /> : null}
            </View>
          );
        }}
      />
      {selecting ? (
        <View style={[styles.selectBar, { bottom: insets.bottom + space.lg }]}>
          <IconButton icon="close" label="Cancel selection" onPress={endSelecting} />
          <Text style={[type.titleSmall, styles.grow]} numberOfLines={1}>
            {selected.size} selected
          </Text>
          {acting ? <ActivityIndicator color={m3.primary} /> : null}
          <IconButton icon="archive-outline" label="Archive" onPress={archiveSelected} disabled={acting || !selected.size} />
          <IconButton icon="delete-outline" label="Delete" onPress={deleteSelected} disabled={acting || !selected.size} />
        </View>
      ) : (
        <Fab
          icon={creating ? 'timer-sand' : 'pencil-outline'}
          label="New chat"
          onPress={creating ? () => undefined : newSession}
          style={[styles.fab, { bottom: insets.bottom + space.lg }]}
        />
      )}
      <ModelSheet
        visible={picking}
        onClose={() => setPicking(false)}
        value={project?.model}
        defaultTitle={routing ? 'Auto' : 'The default model'}
        defaultBody={
          routing
            ? autoRow(routing, loaded).body
            : loaded
              ? `Now: ${modelLabel(loaded)}`
              : 'The model chosen in Settings'
        }
        onPick={async (path) => setProject(await client.updateProject(id, { model: path }))}
      />
      <RenameSheet
        session={renaming}
        onClose={() => setRenaming(null)}
        onSave={async (title) => {
          if (!renaming) return;
          const s = await client.renameSession(renaming.id, title);
          emit('chats');
          setSessions((list) => list?.map((x) => (x.id === s.id ? s : x)) ?? null);
          setRenaming(null);
        }}
      />
    </View>
  );
}

function RenameSheet({
  session,
  onClose,
  onSave,
}: {
  session: Session | null;
  onClose: () => void;
  onSave: (title: string) => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTitle(session?.title ?? '');
    setError(null);
  }, [session]);

  const submit = async () => {
    setBusy(true);
    try {
      await onSave(title.trim());
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet visible={session !== null} onClose={onClose} title="Rename chat">
      <Field
        label="Title"
        value={title}
        onChangeText={setTitle}
        autoFocus
        autoCapitalize="sentences"
        onSubmitEditing={submit}
      />
      {error ? <Banner message={error} /> : null}
      <View style={styles.sheetActions}>
        <Button title="Cancel" variant="text" onPress={onClose} />
        <Button title="Save" onPress={submit} loading={busy} disabled={!title.trim()} />
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  working: { color: m3.primary },
  flex: { flex: 1, backgroundColor: m3.surface },
  grow: { flex: 1, minWidth: 0 },
  list: { paddingHorizontal: space.lg, paddingTop: space.sm },
  section: { color: m3.onSurfaceVariant, marginBottom: space.sm, marginLeft: space.xs, marginTop: space.sm },
  sectionRow: { flexDirection: 'row', alignItems: 'center' },
  picked: { backgroundColor: m3.secondaryContainer },
  selectBar: {
    position: 'absolute',
    left: space.lg,
    right: space.lg,
    alignSelf: 'center',
    maxWidth: 720,
    marginHorizontal: 'auto',
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingLeft: space.xs,
    paddingRight: space.md,
    minHeight: 60,
    borderRadius: radius.xl,
    backgroundColor: m3.surfaceContainerHighest,
    borderWidth: 1,
    borderColor: m3.outlineVariant,
    shadowColor: '#000',
    shadowOpacity: 0.4,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 6,
  },
  itemWrap: { backgroundColor: m3.surfaceContainerLow, overflow: 'hidden' },
  itemFirst: { borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, paddingTop: space.xs },
  itemLast: { borderBottomLeftRadius: radius.xl, borderBottomRightRadius: radius.xl, paddingBottom: space.xs },
  row: {
    flex: 1,
    minWidth: 0,
    minHeight: 72,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingLeft: space.xl,
    paddingRight: space.xs,
  },
  rowOuter: { flexDirection: 'row', alignItems: 'center', paddingRight: space.xs },
  rowPressed: { backgroundColor: m3.pressed },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: m3.outlineVariant, marginLeft: space.xl },
  fab: { position: 'absolute', right: space.lg },
  modelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
    marginBottom: space.sm,
    marginLeft: space.xs,
  },
  modelLabel: { color: m3.onSurfaceVariant },
  whereRow: { gap: 4, marginHorizontal: space.xs, marginBottom: space.md },
  wherePath: { color: m3.onSurfaceVariant, marginLeft: space.md },
  deviceChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    backgroundColor: m3.surfaceContainerHighest,
    borderRadius: 999,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  deviceOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    minHeight: 56,
    paddingHorizontal: space.md,
    borderRadius: radius.md,
  },
  leaderCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: m3.surfaceContainerLow,
    borderRadius: radius.xl,
    paddingVertical: space.md,
    paddingLeft: space.lg,
    paddingRight: space.md,
    marginBottom: space.md,
  },
  leaderIcon: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: m3.surfaceContainerHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  leaderBody: { color: m3.onSurfaceVariant, marginTop: 2 },
  sheetHint: { marginBottom: space.md, lineHeight: 20 },
  sheetActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: space.sm, marginTop: space.sm },
});
