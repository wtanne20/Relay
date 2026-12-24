import { useEffect, useMemo, useRef, useState, type ComponentRef, type MutableRefObject, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useClient } from '../lib/connection';
import { useAuthedUri } from '../lib/authedUri';
import { MockupFrame, mockupPage, mockupSize, useMockupPicture, type Size } from './MockupFrame';
import { m3, radius, space, type } from './theme';
import { Icon, type IconName } from './ui';

/**
 * A full-screen viewer for mockups and pictures, like a photo lightbox:
 * each one opens fitted to the screen, zooms with pinch, the mouse wheel,
 * a double tap or the buttons, pans when zoomed in, and flips to the next
 * one with a swipe, the arrows or the arrow keys.
 */

export type MediaItem =
  | { kind: 'mockup'; key: string; title: string; source: string; svg: boolean }
  | { kind: 'stored'; key: string; title: string; name: string };

export type MediaAction = { icon: IconName; label: string; onPress: () => void; keepOpen?: boolean };

type ZoomHandle = { zoomBy: (f: number) => void; fit: () => void; toggle: () => void };

/** Room left around a fitted item. */
const MARGIN = 16;
const SWIPE = 60;

export function MediaViewer({
  items,
  index,
  onClose,
  actions,
}: {
  items: MediaItem[];
  /** The item to open on; null keeps the viewer closed. */
  index: number | null;
  onClose: () => void;
  /** Buttons for the item on screen (Save, Refine this...). */
  actions?: (item: MediaItem) => MediaAction[];
}) {
  const [at, setAt] = useState(index ?? 0);
  const [zoom, setZoom] = useState({ scale: 1, fit: 1 });
  const handle = useRef<ZoomHandle | null>(null);
  const insets = useSafeAreaInsets();
  const win = useWindowDimensions();
  useEffect(() => {
    if (index !== null) setAt(index);
  }, [index]);
  const open = index !== null && items.length > 0;
  const i = Math.min(at, items.length - 1);
  const item = open ? items[i] : null;
  const many = items.length > 1;
  const go = (d: number) => setAt((a) => (a + d + items.length) % items.length);

  useEffect(() => {
    if (!open || Platform.OS !== 'web') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === '+' || e.key === '=') handle.current?.zoomBy(1.25);
      else if (e.key === '-') handle.current?.zoomBy(0.8);
      else if (e.key === '0') handle.current?.fit();
      else if (e.key === 'Escape') onClose();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const fitted = Math.abs(zoom.scale - zoom.fit) < 0.01;
  const stageProps = {
    handle,
    onSwipe: many ? go : () => undefined,
    onScale: (scale: number, fit: number) => setZoom({ scale, fit }),
  };
  const extra = item && actions ? actions(item) : [];

  return (
    <Modal visible={open} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={[styles.root, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={styles.top}>
          <View style={styles.grow}>
            <Text style={[type.titleMedium, styles.light]} numberOfLines={1}>
              {item?.title ?? ''}
            </Text>
            {many ? (
              <Text style={[type.bodySmall, styles.dim]}>
                {i + 1} of {items.length}
              </Text>
            ) : null}
          </View>
          <RoundButton icon="close" label="Close" onPress={onClose} />
        </View>

        <View style={styles.grow}>
          {item ? (
            item.kind === 'stored' ? (
              <StoredSlide key={item.key} name={item.name} {...stageProps} />
            ) : (
              <MockupSlide key={item.key} source={item.source} svg={item.svg} {...stageProps} />
            )
          ) : null}
          {many && Platform.OS === 'web' && win.width >= 600 ? (
            <>
              <View style={[styles.side, { left: space.md }]} pointerEvents="box-none">
                <RoundButton icon="chevron-left" label="Previous" onPress={() => go(-1)} big />
              </View>
              <View style={[styles.side, { right: space.md }]} pointerEvents="box-none">
                <RoundButton icon="chevron-right" label="Next" onPress={() => go(1)} big />
              </View>
            </>
          ) : null}
        </View>

        {many ? (
          <View style={styles.dots}>
            {items.map((it, n) => (
              <Pressable
                key={it.key}
                onPress={() => setAt(n)}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={`Show ${n + 1}: ${it.title}`}
                style={[styles.dot, n === i && styles.dotOn]}
              />
            ))}
          </View>
        ) : null}

        <View style={styles.bottom}>
          <View style={styles.toolbar}>
            {many ? <RoundButton icon="chevron-left" label="Previous" onPress={() => go(-1)} /> : null}
            <RoundButton icon="magnify-minus-outline" label="Zoom out" onPress={() => handle.current?.zoomBy(0.8)} />
            <Pressable
              onPress={() => handle.current?.toggle()}
              style={styles.percent}
              accessibilityRole="button"
              accessibilityLabel={fitted ? 'Show actual size' : 'Fit to screen'}
            >
              <Text style={[type.labelLarge, styles.light]}>{Math.round(zoom.scale * 100)}%</Text>
            </Pressable>
            <RoundButton icon="magnify-plus-outline" label="Zoom in" onPress={() => handle.current?.zoomBy(1.25)} />
            <RoundButton
              icon="fit-to-screen-outline"
              label="Fit to screen"
              onPress={() => handle.current?.fit()}
              dim={fitted}
            />
            {many ? <RoundButton icon="chevron-right" label="Next" onPress={() => go(1)} /> : null}
          </View>
          {extra.length ? (
            <View style={styles.actions}>
              {extra.map((a) => (
                <Pressable
                  key={a.label}
                  onPress={() => {
                    if (!a.keepOpen) onClose();
                    a.onPress();
                  }}
                  style={({ pressed }) => [styles.action, pressed && { opacity: 0.8 }]}
                  accessibilityRole="button"
                >
                  <Icon name={a.icon} size={20} color="#fff" />
                  <Text style={[type.labelLarge, styles.light]}>{a.label}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

type StageProps = {
  handle: MutableRefObject<ZoomHandle | null>;
  onSwipe: (d: 1 | -1) => void;
  onScale: (scale: number, fit: number) => void;
};

function MockupSlide({ source, svg, ...stage }: { source: string; svg: boolean } & StageProps) {
  const page = useMemo(() => mockupPage(source, svg), [source, svg]);
  const size = useMemo(() => mockupSize(source), [source]);
  const [content, setContent] = useState<Size>(size);
  if (Platform.OS === 'web') {
    return (
      <ZoomStage content={content} {...stage}>
        {(s) => (
          <MockupFrame page={page} size={size} scaleFor={() => s} onContent={setContent} interactive={false} />
        )}
      </ZoomStage>
    );
  }
  return <PictureSlide source={source} svg={svg} {...stage} />;
}

/** On the phone, a mockup is a picture the PC drew. */
function PictureSlide({ source, svg, ...stage }: { source: string; svg: boolean } & StageProps) {
  const { pic, error } = useMockupPicture(source, svg);
  if (!pic) return <Waiting error={error} text="Drawing the mockup on your PC…" />;
  return (
    <ZoomStage content={pic} {...stage}>
      {(s) => (
        <Image
          source={{ uri: pic.uri, headers: pic.headers }}
          style={{ width: pic.width * s, height: pic.height * s, backgroundColor: '#fff' }}
          resizeMode="stretch"
          accessibilityLabel="Mockup"
        />
      )}
    </ZoomStage>
  );
}

function StoredSlide({ name, ...stage }: { name: string } & StageProps) {
  const client = useClient();
  const uri = useAuthedUri(client, name);
  const [size, setSize] = useState<Size | null>(null);
  const source = useMemo(
    () =>
      uri && client
        ? Platform.OS === 'web'
          ? { uri }
          : { uri, headers: { Authorization: `Bearer ${client.creds.token}` } }
        : null,
    [uri, client],
  );
  useEffect(() => {
    if (!source) return;
    let alive = true;
    const done = (width: number, height: number) => alive && width > 0 && setSize({ width, height });
    if ('headers' in source && source.headers) Image.getSizeWithHeaders(source.uri, source.headers, done, () => undefined);
    else Image.getSize(source.uri, done, () => undefined);
    return () => {
      alive = false;
    };
  }, [source]);
  if (!source || !size) return <Waiting error={null} text="Loading the picture…" />;
  return (
    <ZoomStage content={size} {...stage}>
      {(s) => (
        <Image
          source={source}
          style={{ width: size.width * s, height: size.height * s }}
          resizeMode="stretch"
          accessibilityIgnoresInvertColors
        />
      )}
    </ZoomStage>
  );
}

function Waiting({ error, text }: { error: string | null; text: string }) {
  return (
    <View style={styles.waiting}>
      {error ? (
        <>
          <Icon name="image-broken-variant" size={28} color={m3.error} />
          <Text style={[type.bodyMedium, { color: m3.error, textAlign: 'center' }]}>{error}</Text>
        </>
      ) : (
        <>
          <ActivityIndicator color="#fff" />
          <Text style={[type.bodyMedium, styles.dim]}>{text}</Text>
        </>
      )}
    </View>
  );
}

type View3 = { s: number; tx: number; ty: number };
type Point = { x: number; y: number };

/**
 * Shows `children(scale)` (drawn at that scale) fitted to the space, and
 * handles zooming and panning. Drawing at the scale, instead of stretching
 * a small copy, keeps text and pictures sharp when zoomed in.
 */
function ZoomStage({
  content,
  children,
  handle,
  onSwipe,
  onScale,
}: { content: Size; children: (scale: number) => ReactNode } & StageProps) {
  const [stage, setStage] = useState<Size>({ width: 0, height: 0 });
  const [view, setView] = useState<View3>({ s: 1, tx: 0, ty: 0 });
  const [swipe, setSwipe] = useState(0);
  const ref = useRef<ComponentRef<typeof View>>(null);
  const origin = useRef<Point>({ x: 0, y: 0 });

  const fit =
    stage.width > 0
      ? Math.min(1, (stage.width - 2 * MARGIN) / content.width, (stage.height - 2 * MARGIN) / content.height)
      : 1;
  const min = Math.min(fit, 1) * 0.5;
  const max = Math.max(4, fit * 8);

  // Everything a gesture needs, current at every render.
  const live = useRef({ view, stage, content, fit, min, max, onSwipe });
  live.current = { view, stage, content, fit, min, max, onSwipe };

  /** Keeps the item on screen: centred along a side it fits, edges no further in than the frame. */
  const settle = (v: View3): View3 => {
    const { stage: st, content: c, min: lo, max: hi } = live.current;
    const s = Math.min(hi, Math.max(lo, v.s));
    const mx = Math.max(0, (c.width * s - st.width) / 2 + MARGIN);
    const my = Math.max(0, (c.height * s - st.height) / 2 + MARGIN);
    const over = (n: number, m: number) => (m <= MARGIN ? 0 : Math.min(m, Math.max(-m, n)));
    return { s, tx: over(v.tx, mx), ty: over(v.ty, my) };
  };
  const apply = (v: View3) => {
    const next = settle(v);
    live.current.view = next;
    setView(next);
  };
  /** Zoom to `s`, keeping point `p` (from the stage centre) where it is. */
  const zoomAt = (s: number, p: Point = { x: 0, y: 0 }) => {
    const v = live.current.view;
    const next = Math.min(live.current.max, Math.max(live.current.min, s));
    const k = next / v.s;
    apply({ s: next, tx: p.x - (p.x - v.tx) * k, ty: p.y - (p.y - v.ty) * k });
  };
  const toggleAt = (p?: Point) => {
    const { view: v, fit: f } = live.current;
    if (v.s > f * 1.05) apply({ s: f, tx: 0, ty: 0 });
    else zoomAt(Math.max(1, f * 2.5), p);
  };

  handle.current = {
    zoomBy: (k) => zoomAt(live.current.view.s * k),
    fit: () => apply({ s: live.current.fit, tx: 0, ty: 0 }),
    toggle: () => toggleAt(),
  };

  // Each item, and each change of the space, starts fitted; a long page
  // (much taller than the screen) starts at its full width, from the top.
  useEffect(() => {
    if (stage.width <= 0) return;
    const fitWidth = Math.min(1, (stage.width - 2 * MARGIN) / content.width);
    if (fitWidth > fit * 1.6) apply({ s: fitWidth, tx: 0, ty: (content.height * fitWidth - stage.height) / 2 + MARGIN });
    else apply({ s: fit, tx: 0, ty: 0 });
  }, [stage.width, stage.height, content.width, content.height]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => onScale(view.s, fit), [view.s, fit]); // eslint-disable-line react-hooks/exhaustive-deps

  const fromCentre = (pageX: number, pageY: number): Point => ({
    x: pageX - origin.current.x - live.current.stage.width / 2,
    y: pageY - origin.current.y - live.current.stage.height / 2,
  });

  const responder = useMemo(() => {
    type G = {
      mode: 'one' | 'pinch';
      start: View3;
      from: Point;
      dist: number;
      mid: Point;
      t0: number;
      moved: boolean;
      swiping: boolean;
      dx: number;
    };
    let g: G | null = null;
    let lastTap = { t: 0, x: 0, y: 0 };
    const touchesOf = (e: GestureResponderEvent) => {
      const t = e.nativeEvent.touches;
      return t && t.length ? t : [e.nativeEvent];
    };
    const begin = (e: GestureResponderEvent, keep?: Partial<G>) => {
      const t = touchesOf(e);
      const start = live.current.view;
      if (t.length >= 2) {
        const a = fromCentre(t[0].pageX, t[0].pageY);
        const b = fromCentre(t[1].pageX, t[1].pageY);
        g = {
          mode: 'pinch',
          start,
          from: a,
          dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
          mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
          t0: Date.now(),
          moved: true,
          swiping: false,
          dx: 0,
          ...keep,
        };
      } else {
        g = {
          mode: 'one',
          start,
          from: fromCentre(t[0].pageX, t[0].pageY),
          dist: 1,
          mid: { x: 0, y: 0 },
          t0: Date.now(),
          moved: false,
          swiping: false,
          dx: 0,
          ...keep,
        };
      }
    };
    /** 'wide' when the item is wider than the screen, 'tall' when only taller. */
    const zoomed = (): 'wide' | 'tall' | null => {
      const { view: v, stage: st, content: c } = live.current;
      if (c.width * v.s > st.width - 2 * MARGIN + 1) return 'wide';
      return c.height * v.s > st.height - 2 * MARGIN + 1 ? 'tall' : null;
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => begin(e),
      onPanResponderMove: (e) => {
        if (!g) return;
        const t = touchesOf(e);
        if (t.length >= 2) {
          if (g.mode !== 'pinch') {
            setSwipe(0);
            begin(e);
            return;
          }
          const a = fromCentre(t[0].pageX, t[0].pageY);
          const b = fromCentre(t[1].pageX, t[1].pageY);
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          const { min: lo, max: hi } = live.current;
          const s = Math.min(hi, Math.max(lo, (g.start.s * dist) / g.dist));
          const k = s / g.start.s;
          apply({ s, tx: mid.x - (g.mid.x - g.start.tx) * k, ty: mid.y - (g.mid.y - g.start.ty) * k });
          return;
        }
        if (g.mode === 'pinch') {
          // One finger lifted: carry on panning from here.
          begin(e, { moved: true });
          return;
        }
        const p = fromCentre(t[0].pageX, t[0].pageY);
        const dx = p.x - g.from.x;
        const dy = p.y - g.from.y;
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) g.moved = true;
        if (!g.moved) return;
        // Sideways flips to the next item unless the item is wider than the
        // screen; anything else pans (a long page scrolls up and down).
        if (!g.swiping && (zoomed() === 'wide' || (zoomed() && Math.abs(dy) >= Math.abs(dx)))) {
          apply({ s: g.start.s, tx: g.start.tx + dx, ty: g.start.ty + dy });
        } else if (g.swiping || Math.abs(dx) > Math.abs(dy)) {
          g.swiping = true;
          g.dx = dx;
          setSwipe(dx);
        }
      },
      onPanResponderRelease: () => {
        if (!g) return;
        const done = g;
        g = null;
        setSwipe(0);
        if (done.swiping) {
          if (Math.abs(done.dx) > SWIPE) live.current.onSwipe(done.dx < 0 ? 1 : -1);
          return;
        }
        if (done.moved || done.mode === 'pinch' || Date.now() - done.t0 > 300) return;
        const now = Date.now();
        const p = done.from;
        if (now - lastTap.t < 320 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 40) {
          lastTap = { t: 0, x: 0, y: 0 };
          toggleAt(p);
        } else {
          lastTap = { t: now, x: p.x, y: p.y };
        }
      },
      onPanResponderTerminate: () => {
        g = null;
        setSwipe(0);
      },
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Desktop: the wheel or a trackpad pinch zooms at the pointer; a
  // two-finger trackpad scroll pans once zoomed in.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const el = ref.current as unknown as HTMLElement | null;
    if (!el?.addEventListener) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const p = { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
      const lines = e.deltaMode === 1 ? 16 : 1;
      const trackpadScroll = !e.ctrlKey && (e.deltaX !== 0 || Math.abs(e.deltaY) < 40) && e.deltaMode === 0;
      if (trackpadScroll) {
        const v = live.current.view;
        apply({ s: v.s, tx: v.tx - e.deltaX, ty: v.ty - e.deltaY });
        return;
      }
      const k = Math.exp((-e.deltaY * lines * (e.ctrlKey ? 0.01 : 0.002)));
      zoomAt(live.current.view.s * k, p);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const w = content.width * view.s;
  const h = content.height * view.s;
  return (
    <View
      ref={ref}
      style={[styles.stage, Platform.OS === 'web' && ({ cursor: view.s > fit * 1.01 ? 'grab' : 'zoom-in' } as object)]}
      onLayout={(e) => {
        const { width, height } = e.nativeEvent.layout;
        setStage({ width, height });
        ref.current?.measureInWindow((x, y) => {
          origin.current = { x, y };
        });
      }}
      {...responder.panHandlers}
    >
      {stage.width > 0 ? (
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            left: (stage.width - w) / 2 + view.tx + swipe,
            top: (stage.height - h) / 2 + view.ty,
            width: w,
            height: h,
            opacity: swipe ? Math.max(0.4, 1 - Math.abs(swipe) / 600) : 1,
          }}
        >
          {children(view.s)}
        </View>
      ) : null}
    </View>
  );
}

function RoundButton({
  icon,
  label,
  onPress,
  big,
  dim,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  big?: boolean;
  dim?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={4}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        styles.round,
        big && styles.roundBig,
        (pressed || hovered) && { backgroundColor: 'rgba(255,255,255,0.18)' },
        dim && { opacity: 0.45 },
      ]}
    >
      <Icon name={icon} size={big ? 28 : 22} color="#fff" />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0b0b0d' },
  grow: { flex: 1, minWidth: 0 },
  light: { color: '#fff' },
  dim: { color: 'rgba(255,255,255,0.65)' },
  top: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingLeft: space.lg,
    paddingRight: space.sm,
    paddingVertical: space.sm,
  },
  stage: { flex: 1, overflow: 'hidden' },
  waiting: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: space.md, padding: space.xl },
  side: { position: 'absolute', top: 0, bottom: 0, justifyContent: 'center' },
  dots: { flexDirection: 'row', justifyContent: 'center', flexWrap: 'wrap', gap: 8, paddingTop: space.sm },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: 'rgba(255,255,255,0.35)' },
  dotOn: { width: 20, backgroundColor: '#fff' },
  bottom: { alignItems: 'center', gap: space.sm, padding: space.md },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: space.xs,
    paddingVertical: space.xs,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  percent: { minWidth: 60, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill },
  round: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  roundBig: { width: 48, height: 48, borderRadius: 24, backgroundColor: 'rgba(255,255,255,0.1)' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: space.sm },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.lg,
    height: 40,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.14)',
  },
});
