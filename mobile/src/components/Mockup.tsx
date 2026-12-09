import { createContext, useContext, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';

import { MediaViewer, type MediaItem } from './MediaViewer';
import { MockupFrame, isSvg, mockupPage, mockupSize, mockupTitle, useMockupPicture } from './MockupFrame';
import { colors, m3, mono, radius, space, type } from './theme';
import { Icon } from './ui';

export { isMockup, mockupPage, mockupSize } from './MockupFrame';

/** Mockups are never drawn taller than this in the chat (most of the screen on a phone). */
const INLINE_MAX_HEIGHT = 560;

export type MockupBlock = { lang: string; source: string; complete: boolean };

/** Every finished mockup in one reply, so the viewer can flip through them all. */
export const MockupGallery = createContext<MediaItem[]>([]);

/** The viewer's entry for a finished mockup; `n` counts from 1 within the reply. */
export function mockupItem(b: MockupBlock, n: number, count: number): MediaItem {
  return {
    kind: 'mockup',
    key: `m${n}:${b.source.length}`,
    title: mockupTitle(b.source) ?? (count > 1 ? `Mockup ${n}` : 'Mockup'),
    source: b.source,
    svg: isSvg(b.lang, b.source),
  };
}

/** The live frame (desktop) or the PC's picture (phone), fitted into `width` x `maxHeight`. */
function Preview({ source, svg, width, maxHeight }: { source: string; svg: boolean; width: number; maxHeight: number }) {
  const page = useMemo(() => mockupPage(source, svg), [source, svg]);
  const size = useMemo(() => mockupSize(source), [source]);
  if (Platform.OS === 'web') {
    return (
      <MockupFrame
        page={page}
        size={size}
        scaleFor={(c) => Math.min(1, width / c.width, maxHeight / c.height)}
        interactive={false}
        clip
      />
    );
  }
  return <Picture source={source} svg={svg} width={width} maxHeight={maxHeight} />;
}

function Picture({ source, svg, width, maxHeight }: { source: string; svg: boolean; width: number; maxHeight: number }) {
  const { pic, error } = useMockupPicture(source, svg);
  if (error) {
    return (
      <View style={styles.placeholder}>
        <Icon name="image-broken-variant" size={22} color={m3.error} />
        <Text style={[type.bodySmall, { color: m3.error, textAlign: 'center' }]}>{error}</Text>
      </View>
    );
  }
  if (!pic) {
    return (
      <View style={styles.placeholder}>
        <ActivityIndicator color={m3.primary} />
        <Text style={type.bodySmall}>Drawing the mockup on your PC…</Text>
      </View>
    );
  }
  const scale = Math.min(1, width / pic.width, maxHeight / pic.height);
  return (
    <Image
      source={{ uri: pic.uri, headers: pic.headers }}
      style={{ width: pic.width * scale, height: pic.height * scale, backgroundColor: '#fff' }}
      resizeMode="contain"
      accessibilityLabel="Mockup"
    />
  );
}

/**
 * Mockups the model drew, as one card: several in a row become a set to
 * flip through. The picture fits the chat; tap it (or "Open") for the
 * full-screen viewer, which zooms and flips through every mockup in the
 * reply. While a block is still streaming it shows progress instead.
 */
export function MockupCard({ blocks, start }: { blocks: MockupBlock[]; start: number }) {
  const all = useContext(MockupGallery);
  const [width, setWidth] = useState(0);
  const [at, setAt] = useState(0);
  const [code, setCode] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const win = useWindowDimensions();

  const done = blocks.filter((b) => b.complete);
  const writing = blocks.find((b) => !b.complete);
  const i = Math.min(at, Math.max(0, done.length - 1));
  const cur = done[i];
  // The reply's list, or just this card's if the card is on its own.
  const gallery = all.length ? all : done.map((b, n) => mockupItem(b, n + 1, done.length));
  const here = all.length ? start + i : i;
  const title = gallery[here]?.title ?? 'Mockup';
  const many = done.length > 1;
  const maxHeight = Math.min(INLINE_MAX_HEIGHT, Math.max(240, win.height * 0.62));

  const progress = writing ? (
    <View style={[styles.drawing, cur && styles.drawingBelow]}>
      <ActivityIndicator size="small" color={m3.primary} />
      <Text style={type.bodyMedium}>
        Writing {cur ? 'another' : 'a'} mockup… {writing.source.split('\n').length} lines
      </Text>
    </View>
  ) : null;

  if (!cur) return <View style={styles.card}>{progress}</View>;

  return (
    <View style={styles.card}>
      <View style={styles.bar}>
        <Icon name="palette-outline" size={16} color={m3.onSurfaceVariant} />
        <Text style={[type.labelLarge, styles.title]} numberOfLines={1}>
          {title}
        </Text>
        {many ? (
          <View style={styles.pager}>
            <BarIcon icon="chevron-left" label="Previous mockup" onPress={() => setAt((i - 1 + done.length) % done.length)} />
            <Text style={[type.labelMedium, styles.barText]}>
              {i + 1}/{done.length}
            </Text>
            <BarIcon icon="chevron-right" label="Next mockup" onPress={() => setAt((i + 1) % done.length)} />
          </View>
        ) : null}
        <Pressable onPress={() => setCode((c) => !c)} style={styles.barButton} accessibilityRole="button">
          <Icon name="code-tags" size={16} color={m3.onSurfaceVariant} />
          <Text style={[type.labelMedium, styles.barText]}>{code ? 'Hide code' : 'Code'}</Text>
        </Pressable>
        <Pressable
          onPress={() => setOpen(here)}
          style={styles.barButton}
          accessibilityRole="button"
          accessibilityLabel="Open the mockup full screen"
        >
          <Icon name="arrow-expand" size={16} color={m3.onSurfaceVariant} />
          <Text style={[type.labelMedium, styles.barText]}>Open</Text>
        </Pressable>
      </View>
      <Pressable
        style={styles.stage}
        onLayout={(e) => setWidth(e.nativeEvent.layout.width - 2 * space.sm)}
        onPress={() => setOpen(here)}
        accessibilityRole="imagebutton"
        accessibilityLabel={`${title}. Open full screen`}
      >
        {width > 0 ? (
          <Preview key={i} source={cur.source} svg={isSvg(cur.lang, cur.source)} width={width} maxHeight={maxHeight} />
        ) : null}
      </Pressable>
      {many ? (
        <View style={styles.dots}>
          {done.map((b, n) => (
            <Pressable
              key={n}
              onPress={() => setAt(n)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={`Show mockup ${n + 1}`}
              style={[styles.dot, n === i && styles.dotOn]}
            />
          ))}
        </View>
      ) : null}
      {code ? (
        <ScrollView horizontal style={styles.code} nestedScrollEnabled>
          <Text selectable style={styles.codeText}>
            {cur.source}
          </Text>
        </ScrollView>
      ) : null}
      {progress}
      <MediaViewer items={gallery} index={open} onClose={() => setOpen(null)} />
    </View>
  );
}

function BarIcon({ icon, label, onPress }: { icon: 'chevron-left' | 'chevron-right'; label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={styles.barIcon} hitSlop={4} accessibilityRole="button" accessibilityLabel={label}>
      <Icon name={icon} size={20} color={m3.onSurfaceVariant} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    marginVertical: space.sm,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: m3.outlineVariant,
    backgroundColor: m3.surfaceContainerLow,
    overflow: 'hidden',
  },
  drawing: { flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: space.md },
  drawingBelow: { borderTopWidth: 1, borderTopColor: m3.outlineVariant },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    paddingLeft: space.md,
    paddingRight: space.xs,
    minHeight: 40,
  },
  title: { flex: 1, minWidth: 0, color: m3.onSurfaceVariant, marginLeft: space.xs },
  pager: { flexDirection: 'row', alignItems: 'center' },
  barIcon: { width: 28, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm },
  barButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: space.sm,
    height: 32,
    borderRadius: radius.sm,
  },
  barText: { color: m3.onSurfaceVariant },
  stage: { backgroundColor: m3.surfaceContainer, alignItems: 'center', padding: space.sm },
  dots: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: space.sm,
    backgroundColor: m3.surfaceContainer,
  },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: m3.outlineVariant },
  dotOn: { width: 16, backgroundColor: m3.primary },
  placeholder: {
    width: '100%',
    minHeight: 160,
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
    padding: space.lg,
    backgroundColor: m3.surfaceContainer,
  },
  code: { maxHeight: 320, backgroundColor: colors.code },
  codeText: { color: m3.onSurface, fontFamily: mono, fontSize: 12, lineHeight: 18, padding: space.md },
});
