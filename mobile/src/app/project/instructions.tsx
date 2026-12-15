import { Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Segmented } from '../../components/SettingsControls';
import { TextEditor } from '../../components/TextEditor';
import { m3, space, type } from '../../components/theme';
import { Banner, Button, Field } from '../../components/ui';
import type { RelayClient } from '../../lib/api';
import { useConnection } from '../../lib/connection';
import { usePageStyle } from '../../lib/layout';

type Tab = 'instructions' | 'memory' | 'checks';

const TABS: { value: Tab; label: string }[] = [
  { value: 'instructions', label: 'Instructions' },
  { value: 'memory', label: 'Memory' },
  { value: 'checks', label: 'Checks' },
];

/**
 * What the agent knows about a project: your instructions (like Bionic's
 * project instructions), the notes it saved itself with remember, and the
 * check command Relay runs after it changes files.
 */
export default function ProjectInstructionsScreen() {
  const { id, tab: initialTab } = useLocalSearchParams<{ id: string; tab?: Tab }>();
  const { client } = useConnection();
  const [name, setName] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(initialTab ?? 'instructions');
  const page = usePageStyle();
  if (!client || !id) return null;
  const load = async (pick: (p: Awaited<ReturnType<RelayClient['project']>>) => string | undefined) => {
    const p = await client.project(id);
    setName(p.name);
    return pick(p) ?? '';
  };
  return (
    <View style={styles.flex}>
      <Stack.Screen options={{ title: name ? `${name} instructions` : 'Project instructions' }} />
      <View style={[styles.tabs, page]}>
        <Segmented label="Show" value={tab} options={TABS} onChange={setTab} />
      </View>
      {tab === 'instructions' ? (
        <TextEditor
          key="instructions"
          intro="Added to the agent's instructions for every chat in this project, on top of the project's AGENTS.md file."
          placeholder="e.g. This is a Next.js app. Run npm test before finishing. Never edit the migrations folder."
          load={() => load((p) => p.instructions)}
          save={async (t) => (await client.updateProject(id, { instructions: t })).instructions ?? ''}
        />
      ) : tab === 'memory' ? (
        <TextEditor
          key="memory"
          intro="Notes the agent saved about this project in earlier chats (how to build and test it, where things are, gotchas). Every new chat here starts with them. Fix or delete any that are wrong."
          placeholder="Nothing saved yet. The agent adds notes here as it learns the project, or write your own, one per line."
          load={() => load((p) => p.memory)}
          save={async (t) => (await client.updateProject(id, { memory: t })).memory ?? ''}
        />
      ) : (
        <CheckCommand client={client} id={id} />
      )}
    </View>
  );
}

/** The project's check command: one line, run after the agent changes files. */
function CheckCommand({ client, id }: { client: RelayClient; id: string }) {
  const insets = useSafeAreaInsets();
  const page = usePageStyle();
  const [original, setOriginal] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    client
      .project(id)
      .then((p) => {
        setOriginal(p.check_command ?? '');
        setText(p.check_command ?? '');
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [client, id]);

  const onSave = async () => {
    setSaving(true);
    try {
      const p = await client.updateProject(id, { check_command: text.replace(/\s*\n\s*/g, ' ').trim() });
      setOriginal(p.check_command ?? '');
      setText(p.check_command ?? '');
      setSaved(true);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const dirty = original !== null && text !== original;
  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={[styles.content, page, { paddingBottom: Math.max(insets.bottom, space.md) }]}>
        <Text style={type.bodyMedium}>
          After the agent changes files, Relay runs this command in the project folder when the agent says it's done. If
          it fails, its errors go back to the agent to fix (up to three times) before the task ends. Leave it empty to
          turn checks off.
        </Text>
        {error ? <Banner message={error} /> : null}
        <Field
          label="Check command"
          icon="check-decagram-outline"
          value={text}
          onChangeText={setText}
          editable={original !== null}
          placeholder="e.g. cargo check, npx tsc --noEmit, or pytest -q"
          hint="A quick build, type check or test run works best. It uses the same shell as the agent's commands."
          onSubmitEditing={dirty ? onSave : undefined}
        />
        <Button
          title={dirty || !saved ? 'Save' : 'Saved'}
          icon={!dirty && saved ? 'check' : 'content-save-outline'}
          onPress={onSave}
          loading={saving}
          disabled={!dirty}
        />
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: m3.surface },
  tabs: { paddingHorizontal: space.lg, paddingTop: space.md },
  content: { padding: space.lg, gap: space.md },
});
