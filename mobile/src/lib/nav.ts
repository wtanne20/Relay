import { router, useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useRef } from 'react';
import { BackHandler, Platform } from 'react-native';

import { CHATS_ID } from './types';

/** Where leaving a chat should land: the list of chats it belongs to. */
export type ChatParent =
  | { kind: 'project'; id: string; name: string }
  | { kind: 'images'; id: string; name: string };

type StackRoute = { name: string; params?: Record<string, unknown> };

function routeFor(parent: ChatParent) {
  return parent.kind === 'images' ? 'images/[id]' : 'project/[id]';
}

/**
 * Returns a function that leaves the current chat for its project's list
 * of chats, never for another chat. If that list is already on the stack
 * (the usual case: project, then chat), everything above it is closed, so
 * opening chat after chat from a project doesn't pile up screens that the
 * back button then walks through one by one. If it isn't (the chat was
 * opened from Home, a notification or another chat), the chat is swapped
 * for its project, so the next back goes Home.
 *
 * Plain chats with no project of their own go back to Home, unless they
 * were opened from the Chats list.
 *
 * On Android the hardware back button and back gesture do the same while
 * the chat is on screen.
 */
export function useLeaveChat(parent: ChatParent | null): () => void {
  const navigation = useNavigation();
  const latest = useRef(parent);
  latest.current = parent;

  const leave = useCallback(() => {
    const p = latest.current;
    const state = navigation.getState() as { index: number; routes: StackRoute[] } | undefined;
    const active = state ? state.routes.slice(0, state.index + 1) : [];
    const here = active.length - 1;

    // Not loaded yet: fall back to plain back.
    if (!p) {
      if (router.canGoBack()) router.back();
      else router.replace('/');
      return;
    }

    const name = routeFor(p);
    let at = -1;
    for (let i = here - 1; i >= 0; i--) {
      const r = active[i];
      if (r.name === name && String(r.params?.id ?? '') === p.id) {
        at = i;
        break;
      }
    }
    if (at >= 0) {
      router.dismiss(here - at);
      return;
    }

    if (p.kind === 'project' && p.id === CHATS_ID) {
      const home = active.findIndex((r) => r.name === 'index');
      if (home >= 0 && home < here) router.dismiss(here - home);
      else router.replace('/');
      return;
    }

    router.replace({ pathname: `/${name}` as '/project/[id]', params: { id: p.id, name: p.name } });
  }, [navigation]);

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'android') return undefined;
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        leave();
        return true;
      });
      return () => sub.remove();
    }, [leave]),
  );

  return leave;
}
