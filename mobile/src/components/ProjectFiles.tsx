import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../lib/api';
import { useClient } from '../lib/connection';
import { basename } from '../lib/format';
import type { ExtraPath, Project } from '../lib/types';
import { alert } from './Dialogs';
import { FolderBrowser, samePath, useFolderBrowser } from './FolderPicker';
import { Sheet } from './Sheet';
import { m3, radius, space, type } from './theme';
import { Banner, Button, Icon, IconButton } from './ui';

/**
 * "Also available to the agent": other folders and files on the brain that a
 * project's chats can use, besides the project folder. Each one is read only
 * unless the user lets the agent change it.
 */
export function ProjectFiles({ project, onChange }: { project: Project; onChange: (p: Project) => void }) {
  const client = useClient();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const extras = project.extra_paths ?? [];
  if (!client || project.location?.kind !== 'brain') return null;

  const save = async (next: ExtraPath[]) => {
    setError(null);
    try {
      onChange(await client.updateProject(project.id, { extra_paths: next.map(({ path, write }) => ({ path, write })) }));
    } catch (e) {
      setError(describeError(e));
      throw e;
    }
  };

  const toggleWrite = (e: ExtraPath) =>
    save(extras.map((x) => (x.path === e.path ? { ...x, write: !x.write } : x))).catch(() => undefined);

  const remove = (e: ExtraPath) =>
    alert('Remove from this project?', `The agent won't be able to use ${e.path} any more. Nothing is deleted.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () => save(extras.filter((x) => x.path !== e.path)).catch(() => undefined),
      },
    ]);

  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <View style={styles.grow}>
          <Text style={[type.titleSmall, { color: m3.onSurface }]}>Other folders and files</Text>
          <Text style={[type.bodySmall, styles.muted]}>
            {extras.length
              ? 'The agent can use these as well as the project folder.'
              : 'Give the agent access to more than the project folder.'}
          </Text>
        </View>
        <Button title="Add" icon="plus" variant="tonal" size="small" onPress={() => setAdding(true)} />
      </View>
      {extras.map((e) => (
        <View key={e.path} style={styles.row}>
          <Icon
            name={e.kind === 'file' ? 'file-outline' : e.kind === 'missing' ? 'alert-circle-outline' : 'folder-outline'}
            size={20}
            color={e.kind === 'missing' ? m3.warning : m3.onSurfaceVariant}
          />
          <View style={styles.grow}>
            <Text style={type.bodyMedium} numberOfLines={1}>
              {basename(e.path) || e.path}
            </Text>
            <Text style={[type.bodySmall, styles.muted]} numberOfLines={1} ellipsizeMode="middle">
              {e.kind === 'missing' ? `Not found: ${e.path}` : e.path}
            </Text>
          </View>
          <Pressable
            onPress={() => toggleWrite(e)}
            style={({ pressed }) => [styles.access, e.write && styles.accessWrite, pressed && styles.pressed]}
            accessibilityRole="switch"
            accessibilityState={{ checked: e.write }}
            accessibilityLabel={`Let the agent change ${basename(e.path)}`}
            accessibilityHint="Switches between read only and can edit"
          >
            <Icon
              name={e.write ? 'pencil-outline' : 'eye-outline'}
              size={14}
              color={e.write ? m3.onTertiaryContainer : m3.onSurfaceVariant}
            />
            <Text style={[type.labelMedium, { color: e.write ? m3.onTertiaryContainer : m3.onSurfaceVariant }]}>
              {e.write ? 'Can edit' : 'Read only'}
            </Text>
          </Pressable>
          <IconButton icon="close" size={18} label={`Remove ${basename(e.path)}`} onPress={() => remove(e)} />
        </View>
      ))}
      {error ? <Banner message={error} /> : null}
      <AddPathSheet
        visible={adding}
        project={project}
        onClose={() => setAdding(false)}
        onAdd={async (e) => {
          await save([...extras, e]);
          setAdding(false);
        }}
      />
    </View>
  );
}

function AddPathSheet({
  visible,
  project,
  onClose,
  onAdd,
}: {
  visible: boolean;
  project: Project;
  onClose: () => void;
  onAdd: (e: ExtraPath) => Promise<void>;
}) {
  const client = useClient();
  const [file, setFile] = useState<string | null>(null);
  const [write, setWrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useMemo(() => (client ? (path: string) => client.browseFolders('', path, true) : null), [client]);
  const { folder, browsing, browse, clear } = useFolderBrowser(load, setError);

  useEffect(() => {
    if (visible) {
      clear();
      setFile(null);
      setWrite(false);
      browse('');
    }
  }, [visible, browse, clear]);

  // Opening another folder drops a file picked in the last one.
  useEffect(() => setFile(null), [folder?.path]);

  const target = file ?? folder?.path ?? null;
  const inside =
    !!target &&
    (samePath(target, project.path) ||
      target.replace(/\\/g, '/').toLowerCase().startsWith(`${project.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()}/`));
  const already = !!target && (project.extra_paths ?? []).some((x) => samePath(x.path, target));

  const add = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      await onAdd({ path: target, write });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet visible={visible} onClose={onClose} title="Add a folder or file">
      <Text style={[type.bodySmall, styles.muted, styles.intro]}>
        Open a folder to add it, or pick one file inside it. These are on the brain.
      </Text>
      <FolderBrowser folder={folder} browsing={browsing} onBrowse={browse} pickedFile={file} onPickFile={setFile} />
      <Pressable
        onPress={() => setWrite((w) => !w)}
        style={({ pressed }) => [styles.writeRow, pressed && styles.pressed]}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: write }}
      >
        <Icon name={write ? 'checkbox-marked' : 'checkbox-blank-outline'} size={22} color={write ? m3.primary : m3.onSurfaceVariant} />
        <View style={styles.grow}>
          <Text style={type.bodyMedium}>Let the agent change it</Text>
          <Text style={[type.bodySmall, styles.muted]}>
            Off: the agent can only read it. On: it can also create, edit and delete files there.
          </Text>
        </View>
      </Pressable>
      {inside ? (
        <Text style={[type.bodySmall, { color: m3.warning }]}>This is inside the project folder, so the agent can already use it.</Text>
      ) : already ? (
        <Text style={[type.bodySmall, { color: m3.warning }]}>This is already added.</Text>
      ) : null}
      {error ? <Banner message={error} /> : null}
      <View style={styles.actions}>
        <Button title="Cancel" variant="text" onPress={onClose} />
        <Button
          title={file ? 'Add this file' : 'Add this folder'}
          icon="check"
          onPress={add}
          loading={busy}
          disabled={!target || inside || already}
        />
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: m3.surfaceContainerLow,
    borderRadius: radius.xl,
    paddingVertical: space.md,
    paddingLeft: space.lg,
    paddingRight: space.md,
    marginBottom: space.md,
    gap: space.sm,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingTop: space.xs },
  grow: { flex: 1, minWidth: 0 },
  muted: { color: m3.onSurfaceVariant },
  intro: { marginBottom: space.md },
  access: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: space.sm,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: m3.outlineVariant,
  },
  accessWrite: { backgroundColor: m3.tertiaryContainer, borderColor: m3.tertiaryContainer },
  pressed: { opacity: 0.7 },
  writeRow: { flexDirection: 'row', alignItems: 'flex-start', gap: space.md, marginBottom: space.md },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: space.sm, marginTop: space.md },
});
