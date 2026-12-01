import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { AppState, Linking, StyleSheet, Text, View } from 'react-native';

import {
  allowBackground,
  checkNotifications,
  openNotificationSettings,
  sendTestNotification,
  type NotificationCheck as Check,
} from '../lib/watch';
import { m3, space, type } from './theme';
import { loadPushPrefs } from '../lib/storage';
import { Banner, Button, Icon, type IconName } from './ui';

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

function openSettings() {
  if (!openNotificationSettings()) Linking.openSettings().catch(() => undefined);
}

/**
 * Settings' notification check (Android, background watcher): what on this
 * phone keeps notifications from showing, with a button to fix each, how the
 * watcher is doing, and a test notification.
 */
export function NotificationCheck({ on, always }: { on: boolean; always: boolean }) {
  const [check, setCheck] = useState<Check | null>(null);
  const [tested, setTested] = useState<string | null>(null);

  const refresh = useCallback(() => {
    checkNotifications().then(setCheck).catch(() => undefined);
  }, []);

  useFocusEffect(
    useCallback(() => {
      refresh();
      // Keeps the watcher's status fresh while Settings is open.
      const t = setInterval(refresh, 5000);
      return () => clearInterval(t);
    }, [refresh]),
  );

  // Back from Android's settings: look again.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  useEffect(() => {
    // The watcher starts or stops a moment after the toggles change.
    const t = setTimeout(refresh, 1500);
    return () => clearTimeout(t);
  }, [on, always, refresh]);

  if (!check) return null;
  const now = Date.now();

  const problems: { icon: IconName; text: string; action?: { label: string; run: () => void } }[] = [];
  if (!check.allowed) {
    problems.push({
      icon: 'bell-off-outline',
      text: "Android is blocking Relay's notifications, so none can show. Turn on \"Allow notifications\" for Relay.",
      action: { label: 'Open settings', run: openSettings },
    });
  } else if (check.blockedChannels.length > 0) {
    problems.push({
      icon: 'bell-off-outline',
      text: `These kinds of Relay notifications are switched off: ${check.blockedChannels.join(', ')}.`,
      action: { label: 'Open settings', run: openSettings },
    });
  }
  if (on && check.backgroundRestricted) {
    problems.push({
      icon: 'battery-alert-variant-outline',
      text: 'Battery use for Relay is set to "Restricted", so it can\'t watch your chats in the background. Set it to "Unrestricted".',
      action: { label: 'Fix', run: () => allowBackground() },
    });
  } else if (on && check.batteryOptimized) {
    problems.push({
      icon: 'battery-alert-variant-outline',
      text: 'Android may pause Relay in the background to save battery, which can hold notifications back. Allow it to run in the background.',
      action: { label: 'Allow', run: () => allowBackground() },
    });
  }
  if (on && check.startError && !check.watching) {
    problems.push({
      icon: 'alert-outline',
      text: `Android wouldn't start Relay's background watcher (${check.startError}).`,
    });
  }

  let status: string;
  if (!on) status = 'Notifications are off.';
  else if (!check.watching) {
    status = always
      ? "The background watcher isn't running. It starts again when you open Relay."
      : "The background watcher runs while a chat you started here works. Other tasks are checked every 15 minutes or so.";
  } else if (check.lastReachedAt > 0 && now - check.lastReachedAt < 90_000) {
    status = `Watching. Last heard from your PC ${ago(check.lastReachedAt, now)}.`;
  } else if (check.lastCheckAt > 0) {
    status = check.lastReachedAt > 0
      ? `Watching, but can't reach your PC (last reached ${ago(check.lastReachedAt, now)}).`
      : "Watching, but can't reach your PC yet.";
  } else status = 'Watching.';

  return (
    <View>
      {problems.map((p) => (
        <View key={p.text} style={styles.note}>
          <Icon name={p.icon} size={18} color={m3.warning} />
          <Text style={[type.bodyMedium, styles.grow]}>{p.text}</Text>
          {p.action ? <Button title={p.action.label} variant="text" onPress={p.action.run} /> : null}
        </View>
      ))}
      <View style={styles.note}>
        <Icon
          name={on && check.watching ? 'radar' : 'information-outline'}
          size={18}
          color={m3.onSurfaceVariant}
        />
        <View style={styles.grow}>
          <Text style={[type.bodyMedium, { color: m3.onSurfaceVariant }]}>{status}</Text>
          {tested ? <Text style={[type.bodyMedium, styles.tested]}>{tested}</Text> : null}
        </View>
        <Button
          title="Test"
          variant="text"
          onPress={() => {
            setTested(
              sendTestNotification()
                ? 'Sent. If nothing popped up, check that "Task updates" can pop up on screen in Relay\'s notification settings.'
                : "Android didn't let Relay show it. Use Open settings above.",
            );
            refresh();
          }}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  note: { flexDirection: 'row', gap: space.md, paddingHorizontal: space.lg, paddingBottom: space.md, paddingLeft: 56, alignItems: 'center' },
  tested: { marginTop: space.xs },
});

/**
 * Home: a warning when notifications are on in Relay but Android blocks them,
 * so it doesn't take a trip to Settings to find out why none arrive.
 */
export function NotificationsOffBanner() {
  const [off, setOff] = useState(false);

  const refresh = useCallback(() => {
    (async () => {
      const prefs = await loadPushPrefs();
      if (!prefs.enabled) return setOff(false);
      const c = await checkNotifications();
      setOff(!!c && !c.allowed);
    })().catch(() => undefined);
  }, []);

  useFocusEffect(refresh);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  if (!off) return null;
  return (
    <Banner
      kind="warning"
      icon="bell-off-outline"
      message="Android is blocking Relay's notifications, so you won't hear when tasks finish."
      actionLabel="Turn on"
      onAction={openSettings}
    />
  );
}
