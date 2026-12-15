import { router, usePathname } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { useConnection } from '../lib/connection';
import { emit, on } from '../lib/events';
import { SIDEBAR_COMPACT_BELOW } from '../lib/layout';
import { imagesApi, type ImageChat, type ImageProject } from '../lib/images';
import { CHATS_ID, runningTaskNames, workingLabel, type ModelStatus, type Project, type Session } from '../lib/types';
import { AddProjectSheet } from './AddProjectSheet';
import { NewImageProjectSheet } from './NewImageProjectSheet';
import { Spinner } from './Spinner';
import { BrainBanner, locationLabel, useHere } from './Location';
import { m3, radius, space, statusColor, type } from './theme';
import { Icon, IconButton, Logo } from './ui';

const POLL_MS = 4000;
const CHATS_SHOWN = 8;

/**
 * The desktop sidebar (Claude-app style): new chat, projects with their
 * chats, and the model status and settings at the bottom. Polls the local
 * server so chat titles and running states stay current.
 */
export function Sidebar({ onCollapse }: { onCollapse: () => void }) {
  const { client } = useConnection();
  const pathname = usePathname();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [chats, setChats] = useState<Record<string, Session[]>>({});
  const [plain, setPlain] = useState<Session[]>([]);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [model, setModel] = useState<ModelStatus | null>(null);
  const [adding, setAdding] = useState(false);
  const [imageProjects, setImageProjects] = useState<ImageProject[]>([]);
  const [imageChats, setImageChats] = useState<Record<string, ImageChat[]>>({});
  const [addingImages, setAddingImages] = useState(false);
  /** Queued and running background tasks. */
  const [taskCount, setTaskCount] = useState(0);
  /** Tasks running now (they get a spinner on Tasks). */
  const [tasksRunning, setTasksRunning] = useState(0);
  /** Running task names by chat, so a busy chat says which task it is. */
  const [taskNames, setTaskNames] = useState<Record<string, string>>({});
  const openRef = useRef(open);
  openRef.current = open;

  const activeSession = pathname.startsWith('/session/') ? pathname.slice('/session/'.length) : null;
  const activeProject = pathname.startsWith('/project/') ? pathname.split('/')[2] : null;
  const activeImageChat = pathname.startsWith('/image/') ? pathname.slice('/image/'.length) : null;
  const activeImageProject = pathname.startsWith('/images/') ? pathname.split('/')[2] : null;

  const load = useCallback(async () => {
    if (!client) return;
    try {
      const [ps, m, pl] = await Promise.all([
        client.projects(),
        client.model(),
        client.sessions(CHATS_ID).catch(() => [] as Session[]),
      ]);
      setProjects(ps);
      setModel(m);
      setPlain(pl);
      client
        .queue()
        .then((q) => {
          setTaskCount(q.queued + q.running);
          setTasksRunning(q.running);
          setTaskNames(runningTaskNames(q));
        })
        .catch(() => {
          setTaskCount(0);
          setTasksRunning(0);
          setTaskNames({});
        });
      // Expand the first project by default so a fresh install shows something.
      const expanded = Object.keys(openRef.current).length ? openRef.current : ps[0] ? { [ps[0].id]: true } : {};
      if (expanded !== openRef.current) setOpen(expanded);
      const ids = ps.filter((p) => expanded[p.id]).map((p) => p.id);
      const lists = await Promise.all(ids.map((id) => client.sessions(id).catch(() => [] as Session[])));
      setChats((prev) => {
        const next = { ...prev };
        ids.forEach((id, i) => (next[id] = lists[i]));
        return next;
      });
      const img = imagesApi(client);
      const ips = await img.projects().catch(() => [] as ImageProject[]);
      setImageProjects(ips);
      const openImages = ips.filter((p) => expanded[`img:${p.id}`]);
      const imageLists = await Promise.all(openImages.map((p) => img.chats(p.id).catch(() => [] as ImageChat[])));
      setImageChats(Object.fromEntries(openImages.map((p, i) => [p.id, imageLists[i]])));
    } catch {
      // The status row at the bottom shows when the server is unreachable.
      setModel(null);
    }
  }, [client]);

  // Reload on navigation (a chat was created or renamed) and every few seconds.
  useEffect(() => {
    load();
  }, [load, pathname, open]);
  useEffect(() => {
    const t = setInterval(load, POLL_MS);
    const offProjects = on('projects', load);
    const offChats = on('chats', load);
    return () => {
      clearInterval(t);
      offProjects();
      offChats();
    };
  }, [load]);

  // When a chat is open, make sure its project is expanded.
  useEffect(() => {
    if (!activeSession || !client) return;
    client
      .session(activeSession)
      .then((s) => setOpen((o) => (o[s.project_id] ? o : { ...o, [s.project_id]: true })))
      .catch(() => undefined);
  }, [activeSession, client]);

  // When an image chat is open, expand its image project.
  useEffect(() => {
    if (!activeImageChat || !client) return;
    imagesApi(client)
      .chat(activeImageChat)
      .then((c) => setOpen((o) => (o[`img:${c.project_id}`] ? o : { ...o, [`img:${c.project_id}`]: true })))
      .catch(() => undefined);
  }, [activeImageChat, client]);

  const go = (href: Parameters<typeof router.replace>[0]) => router.replace(href);
  const here = useHere();
  // Small windows keep the sidebar, a little narrower, so the page still fits.
  const { width } = useWindowDimensions();
  const compact = width < SIDEBAR_COMPACT_BELOW;

  return (
    <View style={[styles.side, compact && styles.sideCompact]}>
      <View style={styles.brand}>
        <Logo size={28} />
        <Text style={[type.titleMedium, styles.grow]}>Relay</Text>
        <IconButton icon="dock-left" label="Hide sidebar" onPress={onCollapse} size={20} />
      </View>

      <Pressable
        onPress={() => go('/')}
        style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
          styles.newChat,
          (hovered || pressed) && styles.newChatHover,
        ]}
        accessibilityRole="button"
        accessibilityLabel="New chat"
      >
        <Icon name="plus" size={20} color={m3.primary} />
        <Text style={type.labelLarge}>New chat</Text>
        <Text style={[type.labelMedium, styles.kbd]}>Ctrl N</Text>
      </Pressable>

      <View style={styles.brainRow}>
        <BrainBanner onPress={() => go('/devices')} />
      </View>

      <View style={styles.homeRow}>
        <Row icon="home-outline" label="Home" active={pathname === '/'} onPress={() => go('/')} />
        <Row
          icon="calendar-clock"
          label="Tasks"
          active={pathname === '/tasks'}
          onPress={() => go('/tasks')}
          trailing={
            taskCount ? (
              <View style={styles.countRow}>
                {tasksRunning ? <Spinner size={14} label={`${tasksRunning} running`} /> : null}
                <Text style={[type.labelMedium, styles.count]}>{taskCount}</Text>
              </View>
            ) : undefined
          }
        />
      </View>

      <ScrollView style={styles.grow} contentContainerStyle={styles.list}>
        <View style={styles.sectionRow}>
          <Text style={styles.section}>Chats</Text>
        </View>
        {plain.length === 0 ? <Text style={[type.bodySmall, styles.noChats]}>No chats yet</Text> : null}
        {plain.slice(0, CHATS_SHOWN).map((s) => (
          <Row
            key={s.id}
            label={s.title}
            small
            active={activeSession === s.id}
            status={s.status}
            busyLabel={workingLabel(taskNames[s.id])}
            onPress={() => go({ pathname: '/session/[id]', params: { id: s.id, title: s.title } })}
          />
        ))}
        {plain.length > CHATS_SHOWN ? (
          <Row
            label={`All ${plain.length} chats`}
            small
            muted
            onPress={() => go({ pathname: '/project/[id]', params: { id: CHATS_ID, name: 'Chats' } })}
          />
        ) : null}

        <View style={styles.sectionRow}>
          <Text style={styles.section}>Projects</Text>
          <IconButton icon="folder-plus-outline" label="Add project" onPress={() => setAdding(true)} size={18} />
        </View>
        {projects === null ? <ActivityIndicator color={m3.primary} style={{ marginTop: space.lg }} /> : null}
        {projects?.length === 0 ? <Text style={[type.bodyMedium, styles.empty]}>Add a project to start.</Text> : null}
        {projects?.map((p) => {
          const expanded = !!open[p.id];
          const list = chats[p.id] ?? [];
          const where = locationLabel(p.location, here);
          return (
            <View key={p.id}>
              <Row
                icon={expanded ? 'folder-open-outline' : 'folder-outline'}
                label={p.name}
                where={where && !where.brain ? where : null}
                active={activeProject === p.id}
                running={p.running}
                onPress={() => go({ pathname: '/project/[id]', params: { id: p.id, name: p.name } })}
                trailing={
                  <IconButton
                    icon={expanded ? 'chevron-down' : 'chevron-right'}
                    label={expanded ? `Hide chats in ${p.name}` : `Show chats in ${p.name}`}
                    size={18}
                    onPress={() => setOpen((o) => ({ ...o, [p.id]: !expanded }))}
                  />
                }
              />
              {expanded ? (
                <View style={styles.chats}>
                  {list.length === 0 ? <Text style={[type.bodySmall, styles.noChats]}>No chats yet</Text> : null}
                  {list.slice(0, CHATS_SHOWN).map((s) => (
                    <Row
                      key={s.id}
                      label={s.title}
                      small
                      active={activeSession === s.id}
                      status={s.status}
                      busyLabel={workingLabel(taskNames[s.id])}
                      onPress={() => go({ pathname: '/session/[id]', params: { id: s.id, title: s.title } })}
                    />
                  ))}
                  {list.length > CHATS_SHOWN ? (
                    <Row
                      label={`All ${list.length} chats`}
                      small
                      muted
                      onPress={() => go({ pathname: '/project/[id]', params: { id: p.id, name: p.name } })}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        })}

        <View style={styles.sectionRow}>
          <Text style={styles.section}>Images</Text>
          <IconButton icon="image-plus" label="New image project" onPress={() => setAddingImages(true)} size={18} />
        </View>
        {imageProjects.length === 0 ? (
          <Text style={[type.bodySmall, styles.noChats]}>Make pictures on your GPU</Text>
        ) : null}
        {imageProjects.map((p) => {
          const key = `img:${p.id}`;
          const expanded = !!open[key];
          const list = imageChats[p.id] ?? [];
          return (
            <View key={key}>
              <Row
                icon={expanded ? 'image-multiple' : 'image-multiple-outline'}
                label={p.name}
                active={activeImageProject === p.id}
                running={p.running}
                runningLabel={(n) => (n === 1 ? 'Drawing…' : `${n} drawing`)}
                onPress={() => go({ pathname: '/images/[id]', params: { id: p.id, name: p.name } })}
                trailing={
                  <IconButton
                    icon={expanded ? 'chevron-down' : 'chevron-right'}
                    label={expanded ? `Hide image chats in ${p.name}` : `Show image chats in ${p.name}`}
                    size={18}
                    onPress={() => setOpen((o) => ({ ...o, [key]: !expanded }))}
                  />
                }
              />
              {expanded ? (
                <View style={styles.chats}>
                  {list.length === 0 ? <Text style={[type.bodySmall, styles.noChats]}>No image chats yet</Text> : null}
                  {list.slice(0, CHATS_SHOWN).map((c) => (
                    <Row
                      key={c.id}
                      label={c.title}
                      small
                      active={activeImageChat === c.id}
                      status={c.status === 'running' ? 'running' : 'idle'}
                      busyLabel="Drawing…"
                      onPress={() => go({ pathname: '/image/[id]', params: { id: c.id, title: c.title } })}
                    />
                  ))}
                  {list.length > CHATS_SHOWN ? (
                    <Row
                      label={`All ${list.length} image chats`}
                      small
                      muted
                      onPress={() => go({ pathname: '/images/[id]', params: { id: p.id, name: p.name } })}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        })}
      </ScrollView>

      <View style={styles.footer}>
        <Pressable
          onPress={() => go('/settings')}
          style={({ hovered }: { pressed: boolean; hovered?: boolean }) => [styles.status, hovered && styles.hover]}
          accessibilityRole="button"
          accessibilityLabel="Model status and settings"
        >
          <View
            style={[
              styles.dot,
              {
                backgroundColor: !model
                  ? m3.error
                  : model.state === 'ready'
                    ? model.gpu_fit
                      ? m3.warning
                      : m3.success
                    : model.state === 'idle'
                      ? m3.outline
                      : model.state === 'error'
                        ? m3.error
                        : m3.warning,
              },
            ]}
          />
          <View style={styles.grow}>
            <Text style={type.labelLarge} numberOfLines={1}>
              {!model
                ? 'Server unreachable'
                : model.state === 'ready'
                  ? model.gpu_fit
                    ? 'Partly in system memory (slower)'
                    : 'Selected model'
                  : model.state === 'idle'
                    ? 'Model unloaded'
                    : model.state === 'error'
                      ? 'Model error'
                      : 'Model loading…'}
            </Text>
            {model?.model_path ? (
              <Text style={type.bodySmall} numberOfLines={1}>
                {model.model_path.split(/[\\/]/).pop()}
              </Text>
            ) : null}
          </View>
          <Icon name="cog-outline" size={20} />
        </Pressable>
      </View>

      <NewImageProjectSheet
        visible={addingImages}
        onClose={() => setAddingImages(false)}
        onCreated={(p) => {
          setAddingImages(false);
          setOpen((o) => ({ ...o, [`img:${p.id}`]: true }));
          emit('projects');
          go({ pathname: '/images/[id]', params: { id: p.id, name: p.name } });
        }}
      />
      <AddProjectSheet
        visible={adding}
        onClose={() => setAdding(false)}
        onCreate={async (name, path, deviceId) => {
          if (!client) return;
          const p = await client.createProject(name, path, deviceId);
          setAdding(false);
          setOpen((o) => ({ ...o, [p.id]: true }));
          emit('projects');
          // Open the new project, just as clicking it in the sidebar would.
          go({ pathname: '/project/[id]', params: { id: p.id, name: p.name } });
        }}
      />
    </View>
  );
}

function Row({
  label,
  icon,
  onPress,
  active,
  small,
  muted,
  status,
  trailing,
  where,
  busyLabel = 'Working…',
  running = 0,
  runningLabel = (n) => (n === 1 ? '1 chat working' : `${n} chats working`),
}: {
  busyLabel?: string;
  /** For a project: how many of its chats are working. */
  running?: number;
  runningLabel?: (n: number) => string;
  where?: { text: string; online: boolean } | null;
  label: string;
  icon?: Parameters<typeof Icon>[0]['name'];
  onPress: () => void;
  active?: boolean;
  small?: boolean;
  muted?: boolean;
  status?: Session['status'];
  trailing?: React.ReactNode;
}) {
  const busy = status === 'running';
  const spin = busy || running > 0;
  const flagged = status === 'error';
  return (
    <View style={[styles.rowWrap, active && styles.active]}>
      <Pressable
        onPress={onPress}
        style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
          styles.row,
          small && styles.rowSmall,
          (hovered || pressed) && !active && styles.hover,
        ]}
        accessibilityRole="button"
        accessibilityLabel={[
          label,
          where ? `files on ${where.text}${where.online ? '' : ' (offline)'}` : null,
          busy ? busyLabel : running > 0 ? runningLabel(running) : null,
        ]
          .filter(Boolean)
          .join(', ')}
        accessibilityState={{ selected: !!active }}
      >
        {icon ? <Icon name={icon} size={20} color={active ? m3.onSecondaryContainer : m3.onSurfaceVariant} /> : null}
        <View style={styles.grow}>
          <Text
            style={[
              small ? type.bodyMedium : type.labelLarge,
              {
                color: active ? m3.onSecondaryContainer : muted ? m3.outline : small ? m3.onSurfaceVariant : m3.onSurface,
              },
            ]}
            numberOfLines={1}
          >
            {label}
          </Text>
          {busy || running > 0 ? (
            <Text style={[type.bodySmall, styles.working]} numberOfLines={1}>
              {busy ? busyLabel : runningLabel(running)}
            </Text>
          ) : null}
          {where ? (
            <View style={styles.where}>
              <Icon name="laptop" size={13} color={m3.onSurfaceVariant} />
              <Text style={[type.bodySmall, styles.whereText]} numberOfLines={1}>
                {where.text}
              </Text>
              <View style={[styles.dot, { backgroundColor: where.online ? m3.success : m3.outline }]} />
            </View>
          ) : null}
        </View>
        {spin ? <Spinner size={16} color={statusColor.running} /> : null}
        {flagged ? <View style={[styles.dot, { backgroundColor: m3.error }]} /> : null}
      </Pressable>
      {trailing}
    </View>
  );
}

const styles = StyleSheet.create({
  working: { color: m3.primary },
  side: {
    width: 288,
    backgroundColor: m3.surfaceContainerLow,
    paddingTop: space.md,
    paddingHorizontal: space.md,
  },
  sideCompact: { width: 240, paddingHorizontal: space.sm },
  grow: { flex: 1, minWidth: 0 },
  brand: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingLeft: space.sm, height: 48 },
  newChat: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    height: 48,
    borderRadius: radius.lg,
    paddingHorizontal: space.lg,
    backgroundColor: m3.surfaceContainerHigh,
    marginTop: space.md,
  },
  newChatHover: { backgroundColor: m3.surfaceContainerHighest },
  kbd: { marginLeft: 'auto', color: m3.outline },
  sectionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 36,
    marginTop: space.lg,
    paddingLeft: space.md,
  },
  section: { ...type.section, fontSize: 13 },
  list: { paddingBottom: space.lg },
  homeRow: { marginTop: space.sm },
  brainRow: { marginTop: space.md },
  where: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  whereText: { color: m3.onSurfaceVariant, flexShrink: 1 },
  empty: { paddingHorizontal: space.md, paddingVertical: space.sm },
  rowWrap: { flexDirection: 'row', alignItems: 'center', borderRadius: radius.md },
  row: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    minHeight: 40,
    borderRadius: radius.md,
    paddingLeft: space.md,
    paddingRight: space.sm,
  },
  rowSmall: { minHeight: 34, paddingRight: space.md },
  chats: {
    marginLeft: 22,
    paddingLeft: space.sm,
    borderLeftWidth: 1,
    borderLeftColor: m3.outlineVariant,
    marginBottom: space.xs,
  },
  noChats: { paddingHorizontal: space.md, paddingVertical: 6, color: m3.outline },
  hover: { backgroundColor: m3.hover },
  active: { backgroundColor: m3.secondaryContainer },
  footer: { borderTopWidth: 1, borderTopColor: m3.outlineVariant, paddingVertical: space.sm },
  status: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  countRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  count: {
    minWidth: 22,
    paddingHorizontal: 6,
    marginRight: space.md,
    borderRadius: 11,
    overflow: 'hidden',
    textAlign: 'center',
    lineHeight: 22,
    backgroundColor: m3.primaryContainer,
    color: m3.onPrimaryContainer,
  },
});
