import { memo, useMemo, useState, type ReactNode } from 'react';
import { router } from 'expo-router';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../lib/api';
import { TOKEN_COLORS } from '../lib/highlight';
import { alert } from './Dialogs';
import { useDownload } from '../lib/download';
import { openLink } from '../lib/links';
import { CopyButton, HighlightedCode } from './CopyButton';
import { MockupCard, MockupGallery, isMockup, mockupItem, type MockupBlock } from './Mockup';
import { colors, radius, space } from './theme';
import { Icon } from './ui';

/**
 * A small Markdown renderer covering what coding agents produce: fenced code
 * blocks, headings, bullet/numbered lists (one level of nesting), tables,
 * block quotes, paragraphs, and inline `code`, **bold**, *italic*,
 * [links](url) and bare https:// links. Streaming-safe: an unterminated code
 * fence renders as code.
 */

type Block =
  | { kind: 'code'; lang: string; text: string; closed: boolean }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'list'; ordered: boolean; items: string[]; start: number }
  | { kind: 'quote'; text: string }
  | { kind: 'rule' }
  | { kind: 'table'; head: string[]; rows: string[][] }
  | { kind: 'para'; text: string }
  /** HTML/SVG blocks in a row, drawn as one card to flip through. */
  | { kind: 'mockups'; blocks: MockupBlock[]; start: number };

/** "| a | b |" -> ["a", "b"]; pipes inside `code` are kept. */
function cells(line: string): string[] {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  const out: string[] = [];
  let cur = '';
  let code = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '`') code = !code;
    if (c === '\\' && t[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (c === '|' && !code) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur.trim());
  return out;
}

const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const PAGE_START = /^\s*(<!doctype\s+html|<html[\s>])/i;

/**
 * An HTML page or SVG that starts at `lines[i]` outside any code fence: a line
 * that opens with <!DOCTYPE html>, <html> or <svg>, or a <title> line right
 * before one of those. Runs to the line that closes it, or to the end of the
 * text (not yet closed) while the reply is still being written.
 */
function bareMarkup(lines: string[], i: number): { lang: string; end: number; closed: boolean } | null {
  const first = lines[i];
  let lang: string;
  if (PAGE_START.test(first)) {
    lang = 'html';
  } else if (/^\s*<svg[\s>]/i.test(first)) {
    lang = 'svg';
  } else if (/^\s*<title[\s>]/i.test(first)) {
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j >= lines.length || !PAGE_START.test(lines[j])) return null;
    lang = 'html';
  } else {
    return null;
  }
  const close = lang === 'html' ? /<\/html\s*>/i : /<\/svg\s*>/i;
  for (let j = i; j < lines.length; j++) {
    if (close.test(lines[j])) return { lang, end: j + 1, closed: true };
  }
  return { lang, end: lines.length, closed: false };
}

export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  let para: string[] = [];
  const flush = () => {
    if (para.length) {
      blocks.push({ kind: 'para', text: para.join('\n') });
      para = [];
    }
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)\s*$/);
    if (fence) {
      flush();
      const marker = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) {
        body.push(lines[i]);
        i++;
      }
      const closed = i < lines.length;
      i++; // closing fence (or end of input while streaming)
      blocks.push({ kind: 'code', lang: fence[2] ?? '', text: body.join('\n'), closed });
      continue;
    }
    // A whole HTML page or SVG written without a code fence (some models skip
    // it): read as a code block, so it still shows as a mockup.
    const raw = bareMarkup(lines, i);
    if (raw) {
      flush();
      blocks.push({ kind: 'code', lang: raw.lang, text: lines.slice(i, raw.end).join('\n'), closed: raw.closed });
      i = raw.end;
      continue;
    }
    // A table: a header row, a |---|---| rule, then rows.
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|') && TABLE_RULE.test(lines[i + 1])) {
      flush();
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        const r = cells(lines[i]);
        rows.push(head.map((_, c) => r[c] ?? ''));
        i++;
      }
      blocks.push({ kind: 'table', head, rows });
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flush();
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      blocks.push({ kind: 'rule' });
      i++;
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    const numbered = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (bullet || numbered) {
      flush();
      const ordered = !!numbered;
      const start = numbered ? parseInt(numbered[1], 10) : 1;
      const items: string[] = [];
      const indent = (l: string) => l.length - l.trimStart().length;
      const base = indent(line);
      while (i < lines.length) {
        const b = lines[i].match(/^\s*[-*+]\s+(.*)$/);
        const n = lines[i].match(/^\s*\d+[.)]\s+(.*)$/);
        const m = ordered ? n : b;
        if (items.length && (b || n) && indent(lines[i]) >= base + 2) {
          // Nested item: kept as a "- " line of its parent.
          items[items.length - 1] += `\n- ${(b ?? n)?.[1] ?? ''}`;
          i++;
        } else if (m && indent(lines[i]) <= base + 1) {
          items.push(m[1]);
          i++;
        } else if (items.length && /^\s{2,}\S/.test(lines[i])) {
          // Continuation or a nested list item; kept as lines of the item.
          items[items.length - 1] += `\n${lines[i].trim()}`;
          i++;
        } else if (
          items.length &&
          lines[i].trim() === '' &&
          i + 1 < lines.length &&
          /^\s{2,}[-*+\d]/.test(lines[i + 1])
        ) {
          i++;
        } else {
          break;
        }
      }
      blocks.push({ kind: 'list', ordered, items, start });
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        body.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push({ kind: 'quote', text: body.join('\n') });
      continue;
    }
    if (line.trim() === '') {
      flush();
    } else {
      para.push(line);
    }
    i++;
  }
  flush();
  return blocks;
}

const INLINE =
  /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|\*(?!\s)([^*\n]+?)\*|\b_(?!\s)([^_\n]+?)_\b|\[([^\]]+)\]\(<?(relay-download:\/\/[^)>]+|[^)\s]+)>?\)|(https?:\/\/[^\s<>()\]]+[^\s<>()\].,;:!?'"])/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(INLINE)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push(text.slice(last, idx));
    const key = `${keyPrefix}-${k++}`;
    if (m[1]) {
      out.push(
        <Text key={key} style={styles.inlineCode}>
          {m[2]}
        </Text>,
      );
    } else if (m[3] || m[4]) {
      out.push(
        <Text key={key} style={styles.bold}>
          {renderInline(m[3] ?? m[4], key)}
        </Text>,
      );
    } else if (m[5] || m[6]) {
      out.push(
        <Text key={key} style={styles.italic}>
          {m[5] ?? m[6]}
        </Text>,
      );
    } else if (m[7]) {
      const url = m[8];
      if (/^relay-download:\/\//i.test(url)) {
        out.push(<InlineDownload key={key} label={m[7]} path={downloadPath(url)} />);
      } else {
        out.push(
          <Text key={key} style={styles.link} onPress={() => void openLink(url)} accessibilityRole="link">
            {m[7]}
          </Text>,
        );
      }
    } else if (m[9]) {
      const url = m[9];
      out.push(
        <Text key={key} style={styles.link} onPress={() => void openLink(url)} accessibilityRole="link">
          {url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '')}
        </Text>,
      );
    }
    last = idx + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** True when a run of text holds a link or a download link. */
function hasLink(text: string): boolean {
  return /\]\(|https?:\/\//i.test(text);
}

/**
 * Whether text can be selectable. On Android a selectable Text swallows
 * taps, so links inside it never open: text with a link stays tappable
 * there instead (long-press copy still works on the whole message).
 */
function canSelect(text: string): boolean {
  return Platform.OS !== 'android' || !hasLink(text);
}

/** The project path in a `relay-download://<path>` link. */
function downloadPath(url: string): string {
  const raw = url.replace(/^relay-download:\/\//i, '').trim();
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** A download link inside a sentence or list item. */
function InlineDownload({ label, path }: { label: string; path: string }) {
  const dl = useDownload();
  const [busy, setBusy] = useState(false);
  if (!dl) return <Text>{label}</Text>;
  return (
    <Text
      style={styles.link}
      accessibilityRole="button"
      onPress={async () => {
        if (busy) return;
        setBusy(true);
        try {
          const note = await dl.download(path);
          if (note) alert('Downloaded', note);
        } catch (e) {
          alert("Couldn't download the file", describeError(e));
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? `${label} (downloading…)` : label}
    </Text>
  );
}

export function CodeBlock({ lang, text }: { lang: string; text: string }) {
  return (
    <View style={styles.codeBlock}>
      <View style={styles.codeHead}>
        <Text style={styles.codeLang} numberOfLines={1}>
          {lang || 'text'}
        </Text>
        <CopyButton text={text} />
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator nestedScrollEnabled contentContainerStyle={styles.codeBody}>
        <Text selectable style={styles.codeText}>
          <HighlightedCode code={text} lang={lang} />
        </Text>
      </ScrollView>
    </View>
  );
}

/** A link on a line of its own, like "Buy on Amazon", shown as a button. */
function LinkButton({ label, url }: { label: string; url: string }) {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    host = '';
  }
  return (
    <Pressable
      onPress={() => void openLink(url)}
      style={({ pressed }) => [styles.linkButton, pressed && { backgroundColor: colors.surfaceRaised }]}
      accessibilityRole="link"
      accessibilityHint={host}
    >
      <Icon name="open-in-new" size={16} color={colors.accent} />
      <Text style={styles.linkButtonText}>{label}</Text>
    </Pressable>
  );
}

/**
 * A `relay-download://<path>` link: downloads the file from the current
 * project and opens it (install an APK, open a zip, view an image).
 */
function DownloadButton({ label, path }: { label: string; path: string }) {
  const dl = useDownload();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  if (!dl) {
    // No project context (e.g. a plain chat): show the label, not a button.
    return (
      <Text selectable style={styles.para}>
        {label}
      </Text>
    );
  }
  return (
    <View style={styles.downloadWrap}>
      <View style={styles.downloadRow}>
        <Pressable
          onPress={async () => {
            setBusy(true);
            setError(null);
            setNote(null);
            try {
              setNote(await dl.download(path));
            } catch (e) {
              setError(describeError(e));
            } finally {
              setBusy(false);
            }
          }}
          disabled={busy}
          style={({ pressed }) => [
            styles.linkButton,
            pressed && !busy && { backgroundColor: colors.surfaceRaised },
            busy && { opacity: 0.7 },
          ]}
          accessibilityRole="button"
          accessibilityLabel={`Download ${label}`}
        >
          {busy ? (
            <ActivityIndicator size="small" color={colors.accent} />
          ) : (
            <Icon name="download" size={16} color={colors.accent} />
          )}
          <Text style={styles.linkButtonText}>{busy ? 'Downloading…' : label}</Text>
        </Pressable>
        {/\.(glb)$/i.test(path) ? (
          <Pressable
            onPress={() => router.push({ pathname: '/model3d', params: { projectId: dl.projectId, path } })}
            style={({ pressed }) => [styles.linkButton, pressed && { backgroundColor: colors.surfaceRaised }]}
            accessibilityRole="button"
            accessibilityLabel={`View ${path.split('/').pop()} in 3D`}
          >
            <Icon name="rotate-3d-variant" size={16} color={colors.accent} />
            <Text style={styles.linkButtonText}>View in 3D</Text>
          </Pressable>
        ) : null}
      </View>
      {error ? <Text style={styles.downloadError}>{error}</Text> : null}
      {note ? <Text style={styles.downloadNote}>{note}</Text> : null}
    </View>
  );
}

interface LinkLineProps {
  label: string;
  url: string;
}

const DOWNLOAD_LINE = /^\[([^\]]+)\]\(<?(relay-download:\/\/[^)>]+)>?\)$/i;
const WEB_LINE = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/i;

/** The links in a paragraph made only of links, one per line; else null. */
function linkLines(text: string): LinkLineProps[] | null {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const out: LinkLineProps[] = [];
  for (const l of lines) {
    const m = l.match(DOWNLOAD_LINE) ?? l.match(WEB_LINE);
    if (!m) return null;
    out.push({ label: m[1], url: m[2] });
  }
  return out;
}

function LinkLine({ label, url }: LinkLineProps) {
  return /^relay-download:\/\//i.test(url) ? (
    <DownloadButton label={label} path={downloadPath(url)} />
  ) : (
    <LinkButton label={label} url={url} />
  );
}

const HEADING_SIZE = [24, 21, 19, 17];

const SUB = /^(?:[-*+]|\d+[.)])\s+(.*)$/;

/** A list item; nested "- sub" lines become an indented list. */
function ListItem({ text, k, color }: { text: string; k: string; color: string }) {
  const lines = text.split('\n');
  const first = lines.findIndex((l) => SUB.test(l));
  if (first < 0) {
    return (
      <Text selectable={canSelect(text)} style={[styles.para, styles.listText, { color }]}>
        {renderInline(text, k)}
      </Text>
    );
  }
  const lead = lines.slice(0, first).join('\n');
  const subs: string[] = [];
  for (const l of lines.slice(first)) {
    const m = l.match(SUB);
    if (m) subs.push(m[1]);
    else if (subs.length) subs[subs.length - 1] += `\n${l}`;
  }
  return (
    <View style={styles.listText}>
      {lead ? (
        <Text selectable={canSelect(lead)} style={[styles.para, { color }]}>
          {renderInline(lead, k)}
        </Text>
      ) : null}
      {subs.map((sub, j) => (
        <View key={`${k}-s${j}`} style={styles.listItem}>
          <Text style={[styles.para, styles.listMarker, { color: colors.textMuted }]}>◦</Text>
          <Text selectable={canSelect(sub)} style={[styles.para, styles.listText, { color }]}>
            {renderInline(sub, `${k}-s${j}`)}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** A table that scrolls sideways when it's wider than the screen. */
function Table({ head, rows, k, color }: { head: string[]; rows: string[][]; k: string; color: string }) {
  // Size each column to its longest cell, so small tables fit a phone.
  const plain = (t: string) => t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '');
  const widths = head.map((h, c) => {
    const longest = Math.max(plain(h).length, ...rows.map((r) => plain(r[c] ?? '').length));
    return Math.min(240, Math.max(72, longest * 7.5 + 24));
  });
  const cell = (t: string, key: string, bold: boolean, c: number) => (
    <View key={key} style={[styles.cell, { width: widths[c] }]}>
      <Text selectable={canSelect(t)} style={[styles.cellText, { color }, bold && styles.bold]}>
        {renderInline(t, key)}
      </Text>
    </View>
  );
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator nestedScrollEnabled style={styles.tableScroll}>
      <View style={styles.table}>
        <View style={[styles.tr, styles.thead]}>{head.map((h, c) => cell(h, `${k}-h${c}`, true, c))}</View>
        {rows.map((r, ri) => (
          <View key={`${k}-r${ri}`} style={[styles.tr, ri > 0 && styles.trBorder]}>
            {r.map((t, c) => cell(t, `${k}-r${ri}c${c}`, false, c))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

function sameBlock(a: Block, b: Block): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * One block, redrawn only when it changes: while a reply streams in, only
 * its last block grows, so the ones above it are left alone.
 */
const BlockView = memo(
  function BlockView({ b, k: key, color }: { b: Block; k: string; color: string }) {
    switch (b.kind) {
      case 'mockups':
        return <MockupCard key={key} blocks={b.blocks} start={b.start} />;
      case 'code':
        return <CodeBlock key={key} lang={b.lang} text={b.text} />;
      case 'heading':
        return (
          <Text
            key={key}
            selectable={canSelect(b.text)}
            style={[styles.heading, { color, fontSize: HEADING_SIZE[Math.min(b.level, 4) - 1] }]}
          >
            {renderInline(b.text, key)}
          </Text>
        );
      case 'rule':
        return <View key={key} style={styles.rule} />;
      case 'quote':
        return (
          <View key={key} style={styles.quote}>
            <Text selectable={canSelect(b.text)} style={[styles.para, { color: colors.textMuted }]}>
              {renderInline(b.text, key)}
            </Text>
          </View>
        );
      case 'list':
        return (
          <View key={key} style={styles.list}>
            {b.items.map((item, j) => (
              <View key={`${key}-${j}`} style={styles.listItem}>
                <Text style={[styles.para, styles.listMarker, { color: colors.textMuted }]}>
                  {b.ordered ? `${b.start + j}.` : '•'}
                </Text>
                <ListItem text={item} k={`${key}-${j}`} color={color} />
              </View>
            ))}
          </View>
        );
      case 'table':
        return <Table key={key} head={b.head} rows={b.rows} k={key} color={color} />;
      case 'para': {
        // Links on lines of their own become buttons, one per line:
        // [Download app.apk](relay-download://app.apk)
        // [Buy on Amazon](https://amazon.com/...)
        const buttons = linkLines(b.text);
        if (buttons) {
          if (buttons.length === 1) return <LinkLine key={key} {...buttons[0]} />;
          return (
            <View key={key}>
              {buttons.map((l, j) => (
                <LinkLine key={`${key}-${j}`} {...l} />
              ))}
            </View>
          );
        }
        return (
          <Text key={key} selectable={canSelect(b.text)} style={[styles.para, { color }]}>
            {renderInline(b.text, key)}
          </Text>
        );
      }
    }
  },
  (a, b) => a.k === b.k && a.color === b.color && sameBlock(a.b, b.b),
);

/**
 * Mockup code blocks in a row become one 'mockups' block; also returns
 * every finished mockup in the reply, for the viewer to flip through.
 */
function groupMockups(blocks: Block[]): { blocks: Block[]; mockups: MockupBlock[] } {
  const out: Block[] = [];
  const mockups: MockupBlock[] = [];
  for (const b of blocks) {
    if (b.kind !== 'code' || !isMockup(b.lang, b.text)) {
      out.push(b);
      continue;
    }
    const m = { lang: b.lang, source: b.text, complete: b.closed };
    const last = out[out.length - 1];
    if (last?.kind === 'mockups') last.blocks.push(m);
    else out.push({ kind: 'mockups', blocks: [m], start: mockups.length });
    if (m.complete) mockups.push(m);
  }
  return { blocks: out, mockups };
}

function MarkdownImpl({ text, color = colors.text }: { text: string; color?: string }) {
  const { blocks, mockups } = useMemo(() => groupMockups(parseBlocks(text)), [text]);
  const gallery = useMemo(
    () => mockups.map((m, i) => mockupItem(m, i + 1, mockups.length)),
    // Only finished mockups count, so streaming text doesn't remake the list.
    [mockups.map((m) => m.source).join('\u0000')], // eslint-disable-line react-hooks/exhaustive-deps
  );
  return (
    <MockupGallery.Provider value={gallery}>
      <View>
        {blocks.map((b, i) => (
          <BlockView key={`b${i}`} k={`b${i}`} b={b} color={color} />
        ))}
      </View>
    </MockupGallery.Provider>
  );
}

export const Markdown = memo(MarkdownImpl);

const monoFont = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

const styles = StyleSheet.create({
  para: { fontSize: 16, lineHeight: 25, marginVertical: 4, letterSpacing: 0.15 },
  heading: { fontWeight: '700', marginTop: space.md, marginBottom: space.xs },
  bold: { fontWeight: '700' },
  italic: { fontStyle: 'italic' },
  link: { color: colors.accent, textDecorationLine: 'underline' },
  inlineCode: {
    fontFamily: monoFont,
    fontSize: 14,
    backgroundColor: colors.surfaceRaised,
    color: colors.accent,
    borderRadius: 4,
  },
  codeBlock: {
    backgroundColor: colors.code,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    marginVertical: space.sm,
    overflow: 'hidden',
  },
  codeHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.sm,
    paddingLeft: space.md,
    paddingRight: space.xs,
    paddingVertical: 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  codeLang: { flexShrink: 1, color: colors.textFaint, fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 },
  codeBody: { padding: space.md },
  codeText: { fontFamily: monoFont, fontSize: 13, lineHeight: 19, color: TOKEN_COLORS.plain },
  quote: { borderLeftWidth: 3, borderLeftColor: colors.border, paddingLeft: space.md, marginVertical: space.xs },
  rule: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginVertical: space.md },
  list: { marginVertical: 3 },
  listItem: { flexDirection: 'row' },
  listMarker: { width: 22 },
  listText: { flex: 1 },
  tableScroll: { marginVertical: space.sm },
  table: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  tr: { flexDirection: 'row' },
  trBorder: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  thead: { backgroundColor: colors.surfaceRaised },
  cell: { paddingHorizontal: space.md, paddingVertical: space.sm },
  linkButton: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: space.xs,
    marginVertical: space.xs,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
  },
  linkButtonText: { color: colors.accent, fontSize: 14, fontWeight: '600' },
  downloadWrap: { alignItems: 'flex-start', gap: 2 },
  downloadRow: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  downloadError: { color: colors.danger, fontSize: 13, paddingLeft: space.md },
  downloadNote: { color: colors.textMuted, fontSize: 13, paddingLeft: space.md },
  cellText: { fontSize: 14, lineHeight: 20 },
});
