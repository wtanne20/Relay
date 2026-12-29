import { createElement, useEffect, useState } from 'react';

import { describeError } from '../lib/api';
import { useConnection } from '../lib/connection';

/** Blocks scripts and every network request; inline styles and data: images only. */
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
/** Before the model's own styles, as the server does: no body margin, borders inside widths. */
const RESET = '<style>html,body{margin:0}*,*::before,*::after{box-sizing:border-box}</style>';
const DEFAULT_SIZE = { width: 1280, height: 800 };

export type Size = { width: number; height: number };

/** HTML and SVG code blocks are drawn as mockups. */
export function isMockup(lang: string, text: string): boolean {
  const l = lang.toLowerCase();
  if (l === 'html' || l === 'svg') return true;
  return (l === '' || l === 'xml') && /^\s*<svg[\s>]/i.test(text);
}

export const isSvg = (lang: string, text: string) => lang.toLowerCase() === 'svg' || /^\s*<svg[\s>]/i.test(text);

/** The `relay-size` hint (e.g. 390x844 for a phone screen), else a desktop window. */
export function mockupSize(source: string): Size {
  const m = source.match(/relay-size["']?\s+content=["']?(\d+)x(\d+)/i);
  if (!m) return DEFAULT_SIZE;
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
  return { width: clamp(Number(m[1]), 240, 2560), height: clamp(Number(m[2]), 240, 4000) };
}

/** The mockup's own name: its <title>, if the model gave it one. */
export function mockupTitle(source: string): string | null {
  const m = source.match(/<title(?:\s[^>]*)?>([^<]{1,80})<\/title>/i);
  const t = m?.[1]
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return t || null;
}

/** The page to show: the content policy first in <head>, as the server does. */
export function mockupPage(source: string, svg: boolean): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${CSP}"><meta charset="utf-8">${RESET}`;
  if (svg) {
    return `<!doctype html><html><head>${meta}<style>html,body{margin:0;background:#fff}svg{display:block;max-width:100%;height:auto}</style></head><body>${source}</body></html>`;
  }
  const head = source.match(/<head(?=[\s>])[^>]*>/i);
  if (head?.index !== undefined) {
    const at = head.index + head[0].length;
    return source.slice(0, at) + meta + source.slice(at);
  }
  const html = source.match(/<html(?=[\s>])[^>]*>/i);
  if (html?.index !== undefined) {
    const at = html.index + html[0].length;
    return `${source.slice(0, at)}<head>${meta}</head>${source.slice(at)}`;
  }
  return `<!doctype html><html><head>${meta}</head><body>${source}</body></html>`;
}

/** What a frame measured, by page, so reopening one doesn't jump in size. */
const measured = new Map<string, Size>();

/**
 * Live, sandboxed preview for the desktop app: no scripts, no network.
 *
 * Once it has loaded, the frame is measured: a design wider than the size it
 * asked for (a fixed-width layout, a drawn phone bezel) is widened to show
 * whole instead of being cut off on the right, and one taller than its
 * screen (a long list, a scrolling page) shows all the way down. Reading
 * the frame needs allow-same-origin; scripts stay off (no allow-scripts,
 * and the content policy blocks them), so nothing inside can use that.
 *
 * `scaleFor` picks the zoom for the measured size; the frame is drawn at
 * full size and scaled, so text stays sharp at any zoom.
 */
export function MockupFrame({
  page,
  size,
  scaleFor,
  onContent,
  interactive = true,
  clip = false,
}: {
  page: string;
  size: Size;
  scaleFor: (content: Size) => number;
  onContent?: (content: Size) => void;
  /** Off in the viewer, so drags reach the zoom stage instead of the page. */
  interactive?: boolean;
  /** Show only the first screen of a long page (the viewer shows the rest). */
  clip?: boolean;
}) {
  const [content, setContent] = useState<Size>(measured.get(page) ?? size);
  useEffect(() => {
    const c = measured.get(page) ?? size;
    setContent(c);
    onContent?.(c);
  }, [page, size.width, size.height]); // eslint-disable-line react-hooks/exhaustive-deps
  const measure = (e: { currentTarget: HTMLIFrameElement }) => {
    const doc = e.currentTarget.contentDocument?.documentElement;
    if (!doc || measured.has(page)) return;
    const width = Math.min(4 * size.width, Math.max(size.width, Math.ceil(doc.scrollWidth)));
    const widened = Math.round((size.height * width) / size.width);
    const height = Math.min(4 * size.height, Math.max(widened, Math.ceil(doc.scrollHeight)));
    const c = { width, height };
    measured.set(page, c);
    if (c.width !== content.width || c.height !== content.height) setContent(c);
    onContent?.(c);
  };
  const shown = clip
    ? { width: content.width, height: Math.min(content.height, Math.round((size.height * content.width) / size.width)) }
    : content;
  const scale = scaleFor(shown);
  return createElement(
    'div',
    {
      style: {
        width: shown.width * scale,
        height: shown.height * scale,
        overflow: 'hidden',
        flexShrink: 0,
        background: '#fff',
      },
    },
    createElement('iframe', {
      srcDoc: page,
      sandbox: 'allow-same-origin',
      referrerPolicy: 'no-referrer',
      title: 'Mockup',
      onLoad: measure,
      style: {
        display: 'block',
        width: content.width,
        height: content.height,
        border: 0,
        background: '#fff',
        transform: `scale(${scale})`,
        transformOrigin: '0 0',
        pointerEvents: interactive ? 'auto' : 'none',
      },
    }),
  );
}

export type Rendered = { uri: string; headers: Record<string, string>; width: number; height: number };
/** Pictures already drawn this session, by source. */
const rendered = new Map<string, Omit<Rendered, 'headers'>>();
/** Pictures being drawn, so a card and the viewer don't ask twice. */
const drawing = new Map<string, Promise<Omit<Rendered, 'headers'>>>();

/** The phone shows a picture the PC drew; this asks for it (once per source). */
export function useMockupPicture(source: string, svg: boolean): { pic: Rendered | null; error: string | null } {
  const { client } = useConnection();
  const key = `${svg ? 's' : 'h'}:${source}`;
  const [pic, setPic] = useState(rendered.get(key) ?? null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const done = rendered.get(key);
    if (done) {
      setPic(done);
      return;
    }
    if (!client) return;
    let alive = true;
    let job = drawing.get(key);
    if (!job) {
      job = client.mockup(source, svg).then((r) => {
        const p = { uri: client.mockupUrl(r.id), width: r.width, height: r.height };
        rendered.set(key, p);
        return p;
      });
      job.finally(() => drawing.delete(key)).catch(() => undefined);
      drawing.set(key, job);
    }
    setError(null);
    job.then((p) => alive && setPic(p)).catch((e) => alive && setError(describeError(e)));
    return () => {
      alive = false;
    };
  }, [client, key, source, svg]);

  if (!pic || !client) return { pic: null, error };
  return { pic: { ...pic, headers: { Authorization: `Bearer ${client.creds.token}` } }, error };
}
