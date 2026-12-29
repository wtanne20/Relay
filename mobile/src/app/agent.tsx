import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Group, NavRow, NumberRow, SectionTitle, Segmented, TextRow, ToggleRow } from '../components/SettingsControls';
import { m3, radius, space, type } from '../components/theme';
import { Banner, Button, Icon } from '../components/ui';
import { alert } from '../components/Dialogs';
import { describeError } from '../lib/api';
import { usePageStyle } from '../lib/layout';
import { useConnection } from '../lib/connection';
import { basename } from '../lib/format';
import type {
  AgentSettings,
  ApprovalMode,
  Settings,
  SettingsResponse,
  SkillInfo,
  WorkerCleanup,
} from '../lib/types';

const APPROVAL_OPTIONS: { value: ApprovalMode; label: string }[] = [
  { value: 'never', label: 'Never' },
  { value: 'commands', label: 'Commands' },
  { value: 'all_changes', label: 'All changes' },
];

const APPROVAL_HINT: Record<ApprovalMode, string> = {
  never: 'The agent works on its own until the task is done.',
  commands: 'Ask me before running any command.',
  all_changes: 'Ask me before running commands or changing files.',
};

type ThinkingMode = 'off' | 'brief' | 'full';
const THINKING_OPTIONS: { value: ThinkingMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'brief', label: 'Brief' },
  { value: 'full', label: 'Full' },
];
const THINKING_HINT: Record<ThinkingMode, string> = {
  off: 'Answers straight away. Fastest, but less careful on hard tasks.',
  brief: 'Thinks a little before each step. A good balance of speed and care.',
  full: 'Thinks as long as it likes. Slowest and uses the most tokens.',
};
const thinkingMode = (a: AgentSettings): ThinkingMode =>
  !a.thinking ? 'off' : a.brief_thinking === false ? 'full' : 'brief';

const CLEANUP_OPTIONS: { value: WorkerCleanup; label: string }[] = [
  { value: 'keep', label: 'Keep' },
  { value: 'archive', label: 'Archive' },
  { value: 'delete', label: 'Delete' },
];
const CLEANUP_HINT: Record<WorkerCleanup, string> = {
  keep: "A task leader's worker chats stay in the project's list.",
  archive:
    'When a task leader answers, the worker chats of steps that passed move to Archived. Asking for changes to a step brings its chat back.',
  delete:
    'When a task leader answers, the worker chats of steps that passed are deleted. Failed steps are kept so you can see why.',
};

/** Choices for unloading an unused model; 0 keeps it loaded. */
const UNLOAD_MINUTES = [0, 5, 15, 30, 60];
const COMMON_CACHE = ['f16', 'q8_0', 'q4_0'];

function same(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Every agent and model setting, saved to the PC's config.toml. */
export default function AgentSettingsScreen() {
  const page = usePageStyle();
  const { client } = useConnection();
  const insets = useSafeAreaInsets();
  const [meta, setMeta] = useState<SettingsResponse | null>(null);
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [invalid, setInvalid] = useState<Record<string, boolean>>({});
  const [extraArgs, setExtraArgs] = useState('');
  const dirtyRef = useRef(false);

  const load = useCallback(async () => {
    if (!client) return;
    try {
      const [s, sk] = await Promise.all([client.settings(), client.skills().catch(() => [] as SkillInfo[])]);
      setMeta(s);
      setSaved(s.settings);
      setDraft(s.settings);
      setExtraArgs(s.settings.llama.extra_args.join(' '));
      setSkills(sk);
      setInvalid({});
      setError(null);
    } catch (e) {
      setError(describeError(e));
    }
  }, [client]);

  useFocusEffect(
    useCallback(() => {
      // Reload when coming back (e.g. after picking a model), unless there
      // are unsaved edits.
      if (!dirtyRef.current) load();
    }, [load]),
  );

  const dirty = useMemo(() => !!draft && !!saved && !same(draft, saved), [draft, saved]);
  dirtyRef.current = dirty;
  const llamaChanged = !!draft && !!saved && !same(draft.llama, saved.llama);
  const hasInvalid = Object.values(invalid).some(Boolean);

  if (!client) return null;
  if (!draft || !meta || !saved) {
    return (
      <View style={styles.center}>
        {error ? (
          <Banner message={error} actionLabel="Retry" onAction={load} />
        ) : (
          <ActivityIndicator color={m3.primary} />
        )}
      </View>
    );
  }

  const set = <K extends keyof Settings>(section: K, patch: Partial<Settings[K]>) =>
    setDraft((d) =>
      d ? { ...d, [section]: Array.isArray(d[section]) ? patch : { ...(d[section] as object), ...patch } } : d,
    );
  const validity = (key: string) => (ok: boolean) => setInvalid((v) => (v[key] === !ok ? v : { ...v, [key]: !ok }));

  const save = async () => {
    const patch: Partial<Settings> = {};
    for (const k of Object.keys(draft) as (keyof Settings)[]) {
      if (!same(draft[k], saved[k])) (patch as Record<string, unknown>)[k] = draft[k];
    }
    // Tools are turned on and off on their own screen, which saves right
    // away; don't send back the copy loaded here.
    if (patch.agent) {
      const { tools: _tools, ...agent } = patch.agent;
      (patch as Record<string, unknown>).agent = agent;
    }
    setSaving(true);
    try {
      const res = await client.patchSettings(patch);
      setSaved(res.settings);
      setDraft(res.settings);
      setExtraArgs(res.settings.llama.extra_args.join(' '));
      setError(null);
      if (res.model_restarting) {
        alert('Saved', 'The model is reloading with the new settings. This can take a minute.');
      }
    } catch (e) {
      setError(describeError(e));
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    setDraft(saved);
    setExtraArgs(saved.llama.extra_args.join(' '));
    setInvalid({});
  };

  const unloadOptions = (current: number) =>
    (UNLOAD_MINUTES.includes(current) ? UNLOAD_MINUTES : [...UNLOAD_MINUTES, current].sort((x, y) => x - y)).map(
      (m) => ({ value: String(m), label: m === 0 ? 'Never' : `${m} min` }),
    );
  const cacheOptions = (current: string) =>
    (COMMON_CACHE.includes(current) ? COMMON_CACHE : [...COMMON_CACHE, current]).map((v) => ({ value: v, label: v }));
  const vram = meta.gpus.reduce((n, g) => n + g.vram_mb, 0);
  const gpuText = meta.gpus.length
    ? meta.gpus.map((g) => `${g.name} (${Math.round(g.vram_mb / 1024)} GB)`).join(', ')
    : 'No NVIDIA GPU detected';

  const a = draft.agent;
  const s = draft.sampling;
  const l = draft.llama;
  const disabled = new Set(draft.disabled_skills);

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[styles.content, page]}
        keyboardShouldPersistTaps="handled"
      >
        {error ? <Banner message={error} /> : null}

        <SectionTitle title="Model" />
        <Group>
          <NavRow
            label="Model"
            icon="chip"
            value={l.model_path ? basename(l.model_path) : 'Pick automatically'}
            onPress={() => router.push('/models')}
          />
          <View style={styles.note}>
            <Icon name="expansion-card" size={18} color={m3.outline} />
            <Text style={[type.bodyMedium, styles.grow]}>{gpuText}</Text>
          </View>
        </Group>

        <SectionTitle title="Behaviour" />
        <Group>
          <Segmented
            label="Ask before acting"
            icon="hand-back-right-outline"
            hint={APPROVAL_HINT[a.approval]}
            value={a.approval}
            options={APPROVAL_OPTIONS}
            onChange={(v) => set('agent', { approval: v })}
          />
          {a.approval !== 'never' ? (
            <NavRow
              icon="shield-check-outline"
              label="Always allowed"
              value="Commands, folders and sites it doesn't ask about"
              onPress={() => router.push('/approvals')}
            />
          ) : null}
          <Segmented
            label="Thinking"
            icon="head-lightbulb-outline"
            hint={THINKING_HINT[thinkingMode(a)]}
            value={thinkingMode(a)}
            options={THINKING_OPTIONS}
            onChange={(v) => set('agent', { thinking: v !== 'off', brief_thinking: v !== 'full' })}
          />
          <Segmented
            label="Finished worker chats"
            icon="broom"
            hint={CLEANUP_HINT[a.finished_workers ?? 'archive']}
            value={a.finished_workers ?? 'archive'}
            options={CLEANUP_OPTIONS}
            onChange={(v) => set('agent', { finished_workers: v })}
          />
          <NumberRow
            label="Max steps per prompt"
            icon="stairs"
            hint="Model turns before the agent stops."
            value={a.max_steps}
            min={1}
            max={500}
            integer
            onChange={(v) => set('agent', { max_steps: v })}
            onValidity={validity('max_steps')}
          />
          <NumberRow
            label="Command timeout (s)"
            icon="timer-outline"
            hint="Default limit for each command."
            value={a.command_timeout_seconds}
            min={1}
            max={3600}
            integer
            onChange={(v) => set('agent', { command_timeout_seconds: v })}
            onValidity={validity('timeout')}
          />
        </Group>

        <SectionTitle title="Tools" />
        <Group>
          <NavRow
            icon="wrench-outline"
            label="Tools"
            value="See, turn off and add the tools the agent can use"
            onPress={() => router.push('/tools')}
          />
          <TextRow
            label="Brave Search API key"
            icon="key-outline"
            hint="Optional. Without a key, web search uses DuckDuckGo, which needs no account. A free key from brave.com/search/api gives steadier results."
            value={a.search_api_key ?? ''}
            placeholder="Not set"
            onChange={(v) => set('agent', { search_api_key: v.trim() })}
          />
        </Group>

        <SectionTitle
          title="Sampling"
          action={
            same(s, meta.defaults.sampling)
              ? undefined
              : { label: 'Reset', onPress: () => set('sampling', meta.defaults.sampling) }
          }
        />
        <Group>
          <NumberRow
            label="Temperature"
            icon="thermometer"
            hint="Higher is more creative."
            value={s.temperature}
            min={0}
            max={2}
            onChange={(v) => set('sampling', { temperature: v })}
            onValidity={validity('temperature')}
          />
          <NumberRow
            label="Top P"
            icon="chart-bell-curve"
            value={s.top_p}
            min={0}
            max={1}
            onChange={(v) => set('sampling', { top_p: v })}
            onValidity={validity('top_p')}
          />
          <NumberRow
            label="Top K"
            icon="format-list-numbered"
            value={s.top_k}
            min={0}
            max={1000}
            integer
            onChange={(v) => set('sampling', { top_k: v })}
            onValidity={validity('top_k')}
          />
          <NumberRow
            label="Min P"
            icon="filter-outline"
            value={s.min_p}
            min={0}
            max={1}
            onChange={(v) => set('sampling', { min_p: v })}
            onValidity={validity('min_p')}
          />
          <NumberRow
            label="Repeat penalty"
            icon="repeat"
            value={s.repeat_penalty}
            min={0.5}
            max={2}
            onChange={(v) => set('sampling', { repeat_penalty: v })}
            onValidity={validity('repeat')}
          />
          <NumberRow
            label="Presence penalty"
            icon="account-voice"
            value={s.presence_penalty}
            min={-2}
            max={2}
            onChange={(v) => set('sampling', { presence_penalty: v })}
            onValidity={validity('presence')}
          />
          <NumberRow
            label="Max reply tokens"
            icon="text-long"
            hint="0 means no limit."
            value={s.max_tokens}
            min={0}
            max={1048576}
            integer
            onChange={(v) => set('sampling', { max_tokens: v })}
            onValidity={validity('max_tokens')}
          />
        </Group>

        <SectionTitle
          title="Model loading"
          action={
            same(
              { ...l, model_path: '', llama_server_path: '' },
              { ...meta.defaults.llama, model_path: '', llama_server_path: '' },
            )
              ? undefined
              : {
                  label: 'Reset',
                  onPress: () => {
                    set('llama', {
                      ...meta.defaults.llama,
                      model_path: l.model_path,
                      llama_server_path: l.llama_server_path,
                      models_dirs: l.models_dirs,
                    });
                    setExtraArgs('');
                  },
                }
          }
        />
        <Group>
          <NumberRow
            label="Context length"
            icon="book-open-page-variant-outline"
            hint="Tokens the model can see at once. More uses more VRAM."
            value={l.context_size}
            min={512}
            max={1048576}
            integer
            onChange={(v) => set('llama', { context_size: v })}
            onValidity={validity('ctx')}
          />
          <NumberRow
            label="GPU layers"
            icon="expansion-card-variant"
            hint={vram ? '99 puts as much of the model on the GPU as fits.' : 'No GPU found: 0 runs on the CPU.'}
            value={l.gpu_layers}
            min={0}
            max={999}
            integer
            onChange={(v) => set('llama', { gpu_layers: v })}
            onValidity={validity('ngl')}
          />
          <Segmented
            label="Unload when unused"
            icon="power-sleep"
            hint="Frees the GPU for other apps. Loading again takes a few seconds the next time you send a message."
            value={String(l.idle_unload_minutes ?? 15)}
            options={unloadOptions(l.idle_unload_minutes ?? 15)}
            onChange={(v) => set('llama', { idle_unload_minutes: Number(v) })}
          />
          <Segmented
            label="Flash attention"
            icon="flash-outline"
            value={l.flash_attn}
            options={[
              { value: 'on', label: 'On' },
              { value: 'auto', label: 'Auto' },
              { value: 'off', label: 'Off' },
            ]}
            onChange={(v) => set('llama', { flash_attn: v })}
          />
          <Segmented
            label="KV cache (K)"
            icon="memory"
            hint="q8_0 halves cache memory with little quality loss."
            value={l.cache_type_k}
            options={cacheOptions(l.cache_type_k)}
            onChange={(v) => set('llama', { cache_type_k: v })}
          />
          <Segmented
            label="KV cache (V)"
            icon="memory"
            value={l.cache_type_v}
            options={cacheOptions(l.cache_type_v)}
            onChange={(v) => set('llama', { cache_type_v: v })}
          />
          <TextRow
            label="Extra llama-server arguments"
            icon="code-braces"
            hint="Advanced, e.g. --threads 8 --mlock"
            value={extraArgs}
            placeholder="none"
            onChange={(t) => {
              setExtraArgs(t);
              set('llama', { extra_args: t.split(/\s+/).filter(Boolean) });
            }}
          />
        </Group>

        <SectionTitle title="Prompt and skills" />
        <Group>
          <NavRow label="System prompt" icon="text-box-outline" onPress={() => router.push('/system-prompt')} />
          <NavRow
            label="Browse skills"
            value="Install skills from GitHub collections"
            icon="storefront-outline"
            onPress={() => router.push({ pathname: '/browse', params: { tab: 'skills' } })}
          />
          {skills && skills.length === 0 ? (
            <View style={styles.note}>
              <Text style={[type.bodyMedium, styles.grow]}>
                No skills found. Browse skills to install some, or add SKILL.md folders to the skills folder next to config.toml or to LM Studio's skills
                folder.
              </Text>
            </View>
          ) : null}
          {(skills ?? []).map((k) => (
            <ToggleRow
              key={k.path}
              label={k.name}
              hint={k.description}
              icon="puzzle-outline"
              value={!disabled.has(k.name)}
              onChange={(on) => {
                const next = new Set(disabled);
                if (on) next.delete(k.name);
                else next.add(k.name);
                setDraft((d) => (d ? { ...d, disabled_skills: Array.from(next).sort() } : d));
              }}
            />
          ))}
        </Group>

        <SectionTitle title="Notifications" />
        <Group>
          <ToggleRow
            label="Send push notifications"
            icon="bell-outline"
            hint="When a task ends or needs approval. Only the project name, chat title and status are sent."
            value={draft.push.enabled}
            onChange={(v) => set('push', { enabled: v })}
          />
        </Group>
        <View style={{ height: dirty ? 120 : 24 }} />
      </ScrollView>

      {dirty ? (
        <View style={[styles.saveBar, { paddingBottom: Math.max(insets.bottom, space.md) }]}>
          {llamaChanged ? (
            <View style={styles.saveNoteRow}>
              <Icon name="restart" size={16} color={m3.warning} />
              <Text style={[type.bodyMedium, { color: m3.warning }]}>Saving reloads the model.</Text>
            </View>
          ) : null}
          <View style={styles.saveRow}>
            <Button title="Discard" variant="outlined" onPress={discard} style={styles.grow} />
            <Button
              title="Save changes"
              icon="content-save-outline"
              onPress={save}
              loading={saving}
              disabled={hasInvalid}
              style={styles.grow}
            />
          </View>
        </View>
      ) : null}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: m3.surface },
  grow: { flex: 1, minWidth: 0 },
  center: { flex: 1, backgroundColor: m3.surface, justifyContent: 'center', padding: space.lg },
  content: { paddingHorizontal: space.md, paddingBottom: space.lg },
  note: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  saveBar: {
    position: 'absolute',
    left: space.md,
    right: space.md,
    bottom: 0,
    backgroundColor: m3.surfaceContainerHigh,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    paddingHorizontal: space.lg,
    paddingTop: space.lg,
    gap: space.md,
    shadowColor: '#000',
    shadowOpacity: 0.4,
    shadowRadius: 12,
    elevation: 8,
  },
  saveNoteRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  saveRow: { flexDirection: 'row', gap: space.md },
});
