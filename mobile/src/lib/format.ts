import type { Message, ToolCall } from './types';

export function relativeTime(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} d ago`;
  return new Date(t).toLocaleDateString();
}

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min`;
  return `${seconds} s`;
}

export function parseArgs(call: ToolCall): Record<string, unknown> {
  try {
    const v = JSON.parse(call.arguments || '{}');
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function shorten(s: string, max = 60): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/**
 * A path with the file name first and its folder after, so a line cut off
 * on a phone loses the folder, not the name: "units.ts · army-tracker/src/data".
 */
export function pathLabel(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 2) return shorten(path);
  const name = parts.pop() as string;
  let dir = parts.join('/');
  if (dir.length > 40) dir = `…${dir.slice(dir.length - 39)}`;
  return `${shorten(name)} · ${dir}`;
}

/** One-line summary such as "Ran: cargo build — exit 0". */
export function toolSummary(call: ToolCall, result: Message | undefined, running: boolean): string {
  const a = parseArgs(call);
  const path = typeof a.path === 'string' ? a.path : '.';
  const pending = !result;
  switch (call.name) {
    case 'run_command': {
      const cmd = shorten(typeof a.command === 'string' ? a.command : '');
      if (pending) return running ? `Running: ${cmd}…` : `Ran: ${cmd} — no result`;
      const first = result.content.split('\n', 1)[0] ?? '';
      const exit = first.match(/^exit_code: (-?\d+|unknown)/);
      if (exit) return `Ran: ${cmd} — exit ${exit[1]}`;
      if (first.startsWith('timed out')) return `Ran: ${cmd} — timed out`;
      if (first.startsWith('cancelled')) return `Ran: ${cmd} — cancelled`;
      if (first.startsWith('blocked')) return `Blocked: ${cmd}`;
      return `Ran: ${cmd} — failed`;
    }
    case 'read_file':
      return `${pending ? 'Reading' : 'Read'} ${pathLabel(path)}${result?.is_error ? ' — failed' : ''}`;
    case 'write_file':
      return `${pending ? 'Writing' : 'Wrote'} ${pathLabel(path)}${result?.is_error ? ' — failed' : ''}`;
    case 'edit_file':
      return `${pending ? 'Editing' : 'Edited'} ${pathLabel(path)}${result?.is_error ? ' — failed' : ''}`;
    case 'web_search': {
      const q = shorten(typeof a.query === 'string' ? a.query : '');
      return `${pending ? 'Searching the web for' : 'Searched the web for'} “${q}”${result?.is_error ? ' — failed' : ''}`;
    }
    case 'fetch_url': {
      const url = typeof a.url === 'string' ? a.url : '';
      const host = url.replace(/^https?:\/\//i, '').split(/[/?#]/)[0] || url;
      return `${pending ? 'Reading' : 'Read'} ${shorten(host)}${result?.is_error ? ' — failed' : ''}`;
    }
    case 'search_documents': {
      const q = shorten(typeof a.query === 'string' ? a.query : '');
      return `${pending ? 'Searching your documents for' : 'Searched your documents for'} “${q}”${result?.is_error ? ' — failed' : ''}`;
    }
    case 'read_document':
      return `${pending ? 'Reading' : 'Read'} ${shorten(basename(path))}${result?.is_error ? ' — failed' : ''}`;
    case 'list_dir':
      return `${pending ? 'Listing' : 'Listed'} ${pathLabel(path)}${result?.is_error ? ' — failed' : ''}`;
    case 'search_files': {
      const what = typeof a.pattern === 'string' && a.pattern ? `“${shorten(a.pattern)}”` : shorten(String(a.glob ?? 'files'));
      const found = result && !result.is_error ? ` — ${(result.content.split('\n', 1)[0] ?? '').replace(/ \(.*$/, '')}` : '';
      return `${pending ? 'Searching the code for' : 'Searched the code for'} ${what}${result?.is_error ? ' — failed' : found}`;
    }
    case 'remember': {
      const note = shorten(typeof a.note === 'string' ? a.note : '');
      if (result?.is_error) return `Couldn't save to memory: ${note}`;
      if (!note && typeof a.replaces === 'string') return `Removed from the project memory: ${shorten(a.replaces)}`;
      return `${pending ? 'Remembering' : 'Remembered'}: ${note}`;
    }
    case 'notify': {
      const msg = shorten(typeof a.message === 'string' ? a.message : '');
      const asks = a.kind === 'question' || (Array.isArray(a.replies) && a.replies.length > 0);
      if (result?.is_error) return `Notification not sent: ${msg}`;
      if (asks) {
        // The outcome first: on a phone the end of the line is cut off.
        if (pending) return running ? `Waiting for you: ${msg}` : `No answer: ${msg}`;
        const answer = result.content.match(/^The user answered: (.*)$/s);
        return answer ? `You said “${shorten(answer[1], 30)}”: ${msg}` : `No answer: ${msg}`;
      }
      if (a.kind === 'done') return `Will tell you it's done: ${msg}`;
      const pct = typeof a.progress === 'number' ? ` (${Math.round(a.progress)}%)` : '';
      return `Sent you an update${pct}: ${msg}`;
    }
    case 'plan': {
      const steps = Array.isArray(a.steps) ? a.steps.length : 0;
      const what = steps ? `${steps} step${steps === 1 ? '' : 's'}` : 'the steps';
      if (pending) return running ? `Planning ${what}…` : `Stopped planning`;
      if (result.is_error) return `Couldn't plan ${what}`;
      return `Planned ${what}`;
    }
    case 'delegate': {
      const brief = a.brief && typeof a.brief === 'object' ? (a.brief as Record<string, unknown>) : a;
      const goal = shorten(typeof brief.goal === 'string' ? brief.goal : 'a step', 56);
      if (pending) return running ? `Worker on it: ${goal}` : `Stopped: ${goal}`;
      if (result.is_error) return `Couldn't hand off: ${goal}`;
      try {
        const r = JSON.parse(result.content) as { result?: string; step?: number };
        const step = typeof r.step === 'number' ? `Step ${r.step} ` : '';
        return `${step}${r.result === 'passed' ? 'passed' : 'not done'}: ${goal}`;
      } catch {
        return `Handed off: ${goal}`;
      }
    }
    default:
      return `${call.name}${result?.is_error ? ' — failed' : ''}`;
  }
}

/** Steps that often come many in a row and fold into one line, by tool. */
const GROUPED: Record<string, { doing: string; done: string; one: string; many: string } | undefined> = {
  read_file: { doing: 'Reading', done: 'Read', one: 'file', many: 'files' },
  read_document: { doing: 'Reading', done: 'Read', one: 'document', many: 'documents' },
  list_dir: { doing: 'Listing', done: 'Listed', one: 'folder', many: 'folders' },
  search_files: { doing: 'Searching the code', done: 'Searched the code', one: 'time', many: 'times' },
  fetch_url: { doing: 'Reading', done: 'Read', one: 'web page', many: 'web pages' },
  web_search: { doing: 'Searching the web', done: 'Searched the web', one: 'time', many: 'times' },
  search_documents: { doing: 'Searching your documents', done: 'Searched your documents', one: 'time', many: 'times' },
  run_command: { doing: 'Running', done: 'Ran', one: 'command', many: 'commands' },
};

/**
 * Whether back-to-back calls of this tool fold into one line. Steps with a
 * card of their own (file changes, questions, hand-offs) never do; tools
 * Relay doesn't know (MCP and custom tools) do.
 */
export function groupsInARow(name: string): boolean {
  return !['write_file', 'edit_file', 'notify', 'plan', 'delegate', 'report'].includes(name);
}

/** What one step in a folded run was about, without the verb: "units.ts · src/data". */
export function stepLabel(call: ToolCall): string {
  const a = parseArgs(call);
  const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : '');
  switch (call.name) {
    case 'read_file':
    case 'list_dir':
      return pathLabel(str('path') || '.');
    case 'read_document':
      return shorten(basename(str('path')));
    case 'fetch_url':
      return shorten(str('url').replace(/^https?:\/\//i, '').replace(/\/$/, ''), 70);
    case 'web_search':
    case 'search_documents':
      return `“${shorten(str('query'))}”`;
    case 'search_files':
      return str('pattern') ? `“${shorten(str('pattern'))}”` : shorten(str('glob'));
    case 'run_command':
      return shorten(str('command'));
    default: {
      const first = Object.values(a).find((v) => typeof v === 'string') as string | undefined;
      return first ? shorten(first) : call.name;
    }
  }
}

/**
 * One line for a run of the same step: "Reading 18 files · UnitCard.tsx".
 * The latest step's subject comes last, and failures are counted.
 */
export function groupSummary(calls: ToolCall[], results: Map<string, Message>, running: boolean): string {
  const last = calls[calls.length - 1];
  const g = GROUPED[last.name];
  const pending = running && calls.some((c) => !results.get(c.id));
  const n = calls.length;
  const head = g
    ? `${pending ? g.doing : g.done} ${n} ${n === 1 ? g.one : g.many}`
    : `${last.name} ×${n}`;
  const failed = calls.filter((c) => results.get(c.id)?.is_error).length;
  // The subject of the latest step, short: the file name, the host, the query.
  let latest = stepLabel(last);
  if (last.name === 'read_file' || last.name === 'list_dir') latest = latest.split(' · ')[0];
  if (last.name === 'fetch_url') latest = latest.split('/')[0];
  return `${head}${failed ? ` (${failed} failed)` : ''} · ${latest}`;
}

export function toolDetails(call: ToolCall): string {
  const a = parseArgs(call);
  if (call.name === 'run_command' && typeof a.command === 'string') return a.command;
  if (call.name === 'edit_file') {
    return `${String(a.path ?? '')}\n--- old ---\n${String(a.old_text ?? '')}\n--- new ---\n${String(a.new_text ?? '')}`;
  }
  if (call.name === 'write_file') {
    return `${String(a.path ?? '')}\n---\n${String(a.content ?? '')}`;
  }
  try {
    return JSON.stringify(JSON.parse(call.arguments || '{}'), null, 2);
  } catch {
    return call.arguments;
  }
}

/** Last path segment of a Windows or POSIX path. */
export function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}

export function formatBytes(n: number): string {
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(2)} TB`;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.round(n / 1024)} KB`;
}
