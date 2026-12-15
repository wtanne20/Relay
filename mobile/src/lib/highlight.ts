/**
 * A small syntax highlighter for code in chat: splits code into coloured
 * tokens in VS Code's Dark+ colours. It has no state between lines beyond
 * what one pass needs, never throws, and is safe on code that's still
 * streaming in (an unclosed string or comment runs to the end).
 */

export type TokenKind =
  | 'plain'
  | 'comment'
  | 'keyword'
  | 'control'
  | 'string'
  | 'number'
  | 'func'
  | 'type'
  | 'variable'
  | 'property'
  | 'constant'
  | 'punct'
  | 'tag'
  | 'attr'
  | 'selector'
  | 'regex'
  | 'added'
  | 'removed'
  | 'meta';

export type Token = { text: string; kind: TokenKind };

/** VS Code "Dark+" colours. */
export const TOKEN_COLORS: Record<TokenKind, string> = {
  plain: '#D4D4D4',
  comment: '#6A9955',
  keyword: '#569CD6',
  control: '#C586C0',
  string: '#CE9178',
  number: '#B5CEA8',
  func: '#DCDCAA',
  type: '#4EC9B0',
  variable: '#9CDCFE',
  property: '#9CDCFE',
  constant: '#569CD6',
  punct: '#808080',
  tag: '#569CD6',
  attr: '#9CDCFE',
  selector: '#D7BA7D',
  regex: '#D16969',
  added: '#B5CEA8',
  removed: '#CE9178',
  meta: '#569CD6',
};

/** Code longer than this is shown plain, to keep long replies fast. */
export const HIGHLIGHT_LIMIT = 30_000;

type Ctx = {
  src: string;
  /** End of the match being classified. */
  end: number;
  /** Text of the last token that wasn't whitespace. */
  prev: string;
  depth: number;
  inTag: boolean;
  /** Shell: the next word is a command. */
  cmd: boolean;
};

type Out = TokenKind | Token[] | null;
type Rule = { re: RegExp; kind: TokenKind | ((m: string, ctx: Ctx) => Out); when?: (ctx: Ctx) => boolean };

type Lang = {
  rules: Rule[];
  keywords?: Set<string>;
  constants?: Set<string>;
  builtinTypes?: Set<string>;
  caseInsensitive?: boolean;
  /** Words followed by `!` are macros (Rust). */
  macros?: boolean;
  /** Keywords all take the keyword colour (no purple control flow). */
  flatKeywords?: boolean;
  /** Other words stay plain instead of the variable colour. */
  plainWords?: boolean;
  /** Custom classification of a word, before the default. */
  word?: (w: string, ctx: Ctx) => TokenKind | null;
};

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

/** Keywords that change control flow: purple, like VS Code. */
const CONTROL = words(`
  if else elif for foreach while do loop until switch case default match when break continue return yield await
  try catch except finally throw throws raise goto import export from as with in of then fi esac done unless
  require include using package use mod extern pass
`);

const nextChar = (ctx: Ctx) => {
  let i = ctx.end;
  while (i < ctx.src.length && (ctx.src[i] === ' ' || ctx.src[i] === '\t')) i++;
  return ctx.src[i] ?? '';
};

const sticky = (re: RegExp) => new RegExp(re.source, `y${re.flags.replace(/[gy]/g, '')}`);

// Shared rules.
const SLASH_COMMENT: Rule = { re: /\/\/.*/, kind: 'comment' };
const BLOCK_COMMENT: Rule = { re: /\/\*[\s\S]*?(?:\*\/|$)/, kind: 'comment' };
const HASH_COMMENT: Rule = { re: /#.*/, kind: 'comment' };
const DQ: Rule = { re: /"(?:[^"\\\n]|\\.)*"?/, kind: 'string' };
const SQ: Rule = { re: /'(?:[^'\\\n]|\\.)*'?/, kind: 'string' };
const SQ_CLOSED: Rule = { re: /'(?:[^'\\\n]|\\.){1,8}'/, kind: 'string' };
const BACKTICK: Rule = { re: /`(?:[^`\\]|\\[\s\S])*`?/, kind: 'string' };
const NUMBER: Rule = {
  re: /0[xX][\da-fA-F_]+[a-zA-Z\d]*|0[bBoO][0-7_]+[a-zA-Z\d]*|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?[a-zA-Z]*/,
  kind: 'number',
};
const DECORATOR: Rule = { re: /@[A-Za-z_][\w.]*/, kind: 'func' };
const PREPROC: Rule = {
  re: /#\s*[a-z]+/,
  kind: 'control',
  when: (ctx) => ctx.prev === '' || ctx.prev.endsWith('\n'),
};

const C_LIKE_TYPES = words(`
  int long short char float double void bool boolean byte string String usize isize u8 u16 u32 u64 u128 i8 i16
  i32 i64 i128 f32 f64 str any unknown never number object symbol bigint uint int8 int16 int32 int64 uint8 uint16
  uint32 uint64 float32 float64 rune error decimal sbyte ushort ulong nint dynamic Self
`);
const C_LIKE_CONSTANTS = words('true false null nil undefined NaN Infinity None True False this self super');

const JS_KEYWORDS = words(`
  const let var function class extends implements interface type enum namespace module declare abstract public
  private protected readonly static async get set new delete typeof instanceof keyof infer satisfies void yield
  await return if else for while do switch case default break continue try catch finally throw import export from as
  of in debugger with
`);

const langs: Record<string, Lang> = {
  js: {
    rules: [SLASH_COMMENT, BLOCK_COMMENT, DQ, SQ, BACKTICK, DECORATOR, NUMBER],
    keywords: JS_KEYWORDS,
    constants: C_LIKE_CONSTANTS,
    builtinTypes: C_LIKE_TYPES,
  },
  python: {
    rules: [
      { re: /#.*/, kind: 'comment' },
      { re: /[rRbBuUfF]{0,2}("""|''')[\s\S]*?(?:\1|$)/, kind: 'string' },
      { re: /[rRbBuUfF]{0,2}"(?:[^"\\\n]|\\.)*"?/, kind: 'string' },
      { re: /[rRbBuUfF]{0,2}'(?:[^'\\\n]|\\.)*'?/, kind: 'string' },
      DECORATOR,
      NUMBER,
    ],
    keywords: words(`
      def class lambda return if elif else for while break continue pass try except finally raise with as import from
      global nonlocal assert del yield async await in is not and or match case print
    `),
    constants: words('True False None self cls'),
    builtinTypes: words('int float str bool list dict set tuple bytes object type range Exception'),
  },
  rust: {
    rules: [SLASH_COMMENT, BLOCK_COMMENT, DQ, SQ_CLOSED, { re: /#!?\[[^\]\n]*\]?/, kind: 'meta' }, NUMBER],
    keywords: words(`
      fn let mut const static struct enum trait impl pub crate mod use super self Self where for in loop while if else
      match return break continue as ref move async await dyn type unsafe extern box
    `),
    constants: words('true false None Some Ok Err self'),
    builtinTypes: C_LIKE_TYPES,
    macros: true,
  },
  go: {
    rules: [SLASH_COMMENT, BLOCK_COMMENT, DQ, SQ_CLOSED, BACKTICK, NUMBER],
    keywords: words(`
      func package import var const type struct interface map chan go defer select range return if else for switch
      case default break continue fallthrough goto
    `),
    constants: words('true false nil iota'),
    builtinTypes: C_LIKE_TYPES,
  },
  c: {
    rules: [SLASH_COMMENT, BLOCK_COMMENT, PREPROC, DQ, SQ_CLOSED, DECORATOR, NUMBER],
    keywords: words(`
      auto break case catch class const constexpr continue default delete do else enum explicit extern final for friend
      goto if inline namespace new noexcept operator override private protected public register return sizeof static
      struct switch template this throw try typedef typename union using virtual volatile while abstract as base
      checked event fixed foreach in interface internal is lock out params readonly ref sealed stackalloc unsafe var
      async await get set extends implements import package instanceof synchronized throws transient record yield
      val fun object companion data sealed when init lateinit open suspend inline vararg let func guard defer struct
      protocol extension mutating where late required factory dynamic mixin
    `),
    constants: C_LIKE_CONSTANTS,
    builtinTypes: C_LIKE_TYPES,
  },
  shell: {
    rules: [
      { re: /#.*/, kind: 'comment', when: (ctx) => ctx.prev === '' || /[\s;|&(]$/.test(ctx.prev) || ctx.cmd },
      DQ,
      { re: /'[^']*'?/, kind: 'string' },
      { re: /\$\{[^}\n]*\}?|\$\(|\$[\w@#?*!$-]?/, kind: 'variable' },
      {
        re: /--?[A-Za-z][\w-]*/,
        kind: 'keyword',
        when: (ctx) => !ctx.cmd,
      },
      { re: /&&|\|\||[|;]|\(/, kind: (_m, ctx) => ((ctx.cmd = true), 'punct') },
      NUMBER,
    ],
    keywords: words(`
      if then else elif fi for while until do done case esac in function select return exit export local readonly
      declare unset source alias
    `),
    word: (w, ctx) => {
      if (ctx.cmd) {
        ctx.cmd = false;
        if (CONTROL.has(w) || w === 'function') return CONTROL.has(w) ? 'control' : 'keyword';
        return 'func';
      }
      return null;
    },
    plainWords: true,
  },
  powershell: {
    rules: [
      { re: /<#[\s\S]*?(?:#>|$)/, kind: 'comment' },
      HASH_COMMENT,
      DQ,
      { re: /'(?:[^']|'')*'?/, kind: 'string' },
      { re: /\$[\w:]+|\$\{[^}]*\}?/, kind: 'variable' },
      { re: /\[[A-Za-z][\w.]*\]/, kind: 'type' },
      { re: /[A-Za-z]+-[A-Za-z]+\b/, kind: 'func' },
      { re: /-[A-Za-z][\w]*/, kind: 'keyword' },
      NUMBER,
    ],
    keywords: words(`
      function param begin process end if elseif else foreach for while do until switch break continue return try
      catch finally throw trap filter in exit
    `),
    constants: words('$true $false $null'),
    caseInsensitive: true,
  },
  json: {
    rules: [
      SLASH_COMMENT,
      BLOCK_COMMENT,
      { re: /"(?:[^"\\\n]|\\.)*"?/, kind: (_m, ctx) => (nextChar(ctx) === ':' ? 'property' : 'string') },
      { re: /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/, kind: 'number' },
    ],
    constants: words('true false null'),
  },
  yaml: {
    rules: [
      { re: /#.*/, kind: 'comment', when: (ctx) => ctx.prev === '' || /\s$/.test(ctx.prev) },
      { re: /[A-Za-z_$][\w.$-]*(?=\s*:(?:\s|$))/, kind: 'property' },
      DQ,
      SQ,
      { re: /^-{3}$|^\.{3}$/m, kind: 'punct' },
      { re: /[&*][\w-]+/, kind: 'type' },
      NUMBER,
    ],
    constants: words('true false null yes no on off True False Null'),
  },
  toml: {
    rules: [
      HASH_COMMENT,
      { re: /\[\[?[^\]\n]*\]?\]?/, kind: 'type', when: (ctx) => ctx.prev === '' || ctx.prev.endsWith('\n') },
      { re: /[A-Za-z_][\w.-]*(?=\s*=)/, kind: 'property' },
      { re: /("""|''')[\s\S]*?(?:\1|$)/, kind: 'string' },
      DQ,
      SQ,
      NUMBER,
    ],
    constants: words('true false'),
  },
  sql: {
    rules: [{ re: /--.*/, kind: 'comment' }, BLOCK_COMMENT, { re: /'(?:[^']|'')*'?/, kind: 'string' }, DQ, NUMBER],
    keywords: words(`
      select from where and or not in is null as join left right inner outer full cross on group by order having limit
      offset insert into values update set delete create table view index drop alter add column primary key foreign
      references unique default distinct union all case when then else end exists between like desc asc with returning
      if begin commit rollback transaction trigger database schema integer int text varchar char boolean real blob
      date timestamp serial bigint autoincrement constraint check replace pragma
    `),
    constants: words('true false null'),
    caseInsensitive: true,
    flatKeywords: true,
    plainWords: true,
  },
  css: {
    rules: [
      BLOCK_COMMENT,
      { re: /\/\/.*/, kind: 'comment' },
      DQ,
      SQ,
      { re: /@[\w-]+/, kind: 'control' },
      { re: /#[\da-fA-F]{3,8}\b/, kind: 'number', when: (ctx) => ctx.depth > 0 },
      { re: /[{}]/, kind: (m, ctx) => ((ctx.depth = Math.max(0, ctx.depth + (m === '{' ? 1 : -1))), 'punct') },
      { re: /[.#:][\w-]+/, kind: 'selector', when: (ctx) => ctx.depth === 0 || nextChar(ctx) !== ';' },
      { re: /--[\w-]+|-?[A-Za-z][\w-]*(?=\s*:)/, kind: 'property', when: (ctx) => ctx.depth > 0 },
      { re: /\$[\w-]+/, kind: 'variable' },
      { re: /-?(?:\d+\.?\d*|\.\d+)(?:%|[a-zA-Z]+)?/, kind: 'number' },
      { re: /[A-Za-z][\w-]*(?=\()/, kind: 'func' },
      { re: /[A-Za-z][\w-]*/, kind: (_m, ctx) => (ctx.depth === 0 ? 'tag' : 'string') },
    ],
  },
  markup: {
    rules: [
      { re: /<!--[\s\S]*?(?:-->|$)/, kind: 'comment' },
      { re: /<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/, kind: 'string' },
      { re: /<[!?][\w-]*/, kind: (m, ctx) => ((ctx.inTag = true), [{ text: m, kind: 'punct' }]) },
      {
        re: /<\/?[A-Za-z][\w:.-]*/,
        kind: (m, ctx) => {
          ctx.inTag = true;
          const cut = m[1] === '/' ? 2 : 1;
          return [
            { text: m.slice(0, cut), kind: 'punct' },
            { text: m.slice(cut), kind: 'tag' },
          ];
        },
      },
      { re: /\/?>|\?>/, kind: (_m, ctx) => ((ctx.inTag = false), 'punct'), when: (ctx) => ctx.inTag },
      { re: /"[^"]*"?|'[^']*'?/, kind: 'string', when: (ctx) => ctx.inTag },
      { re: /[A-Za-z_:@][\w:.-]*/, kind: 'attr', when: (ctx) => ctx.inTag },
      { re: /&[#\w]+;/, kind: 'constant' },
      { re: /[^<&]+/, kind: 'plain', when: (ctx) => !ctx.inTag },
    ],
  },
  lua: {
    rules: [
      { re: /--\[\[[\s\S]*?(?:\]\]|$)/, kind: 'comment' },
      { re: /--.*/, kind: 'comment' },
      { re: /\[\[[\s\S]*?(?:\]\]|$)/, kind: 'string' },
      DQ,
      SQ,
      NUMBER,
    ],
    keywords: words(`
      and break do else elseif end for function goto if in local not or repeat return then until while
    `),
    constants: words('true false nil self'),
  },
  ruby: {
    rules: [HASH_COMMENT, DQ, SQ, { re: /:[A-Za-z_]\w*[?!]?/, kind: 'constant' }, { re: /@{1,2}\w+/, kind: 'variable' }, NUMBER],
    keywords: words(`
      def class module end if elsif else unless while until for in do return yield begin rescue ensure raise case when
      then and or not self super require require_relative include extend attr_accessor attr_reader attr_writer lambda
      proc puts
    `),
    constants: words('true false nil self'),
  },
  php: {
    rules: [SLASH_COMMENT, BLOCK_COMMENT, HASH_COMMENT, { re: /<\?php|\?>/, kind: 'meta' }, DQ, SQ, { re: /\$\w+/, kind: 'variable' }, NUMBER],
    keywords: words(`
      function class interface trait extends implements public private protected static abstract final const new
      return if else elseif foreach for while do switch case default break continue try catch finally throw use
      namespace echo print as fn match readonly enum
    `),
    constants: words('true false null TRUE FALSE NULL'),
    caseInsensitive: true,
  },
};

const ALIASES: Record<string, string> = {
  js: 'js', javascript: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', typescript: 'js', tsx: 'js', mts: 'js',
  cts: 'js', node: 'js', json5: 'json', vue: 'markup', svelte: 'markup',
  py: 'python', python: 'python', python3: 'python', py3: 'python', pyi: 'python', gyp: 'python',
  rs: 'rust', rust: 'rust',
  go: 'go', golang: 'go',
  c: 'c', h: 'c', cpp: 'c', 'c++': 'c', cc: 'c', cxx: 'c', hpp: 'c', hh: 'c', cs: 'c', csharp: 'c', 'c#': 'c',
  java: 'c', kt: 'c', kts: 'c', kotlin: 'c', swift: 'c', dart: 'c', scala: 'c', groovy: 'c', gradle: 'c',
  objc: 'c', m: 'c', zig: 'c', glsl: 'c', hlsl: 'c', wgsl: 'c', proto: 'c', ino: 'c', arduino: 'c', sol: 'c',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', shell: 'shell', console: 'shell', terminal: 'shell',
  shellsession: 'shell', ksh: 'shell', makefile: 'shell', make: 'shell', mk: 'shell', dockerfile: 'shell',
  docker: 'shell', env: 'shell', dotenv: 'shell', bat: 'shell', cmd: 'shell', batch: 'shell',
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', powershell: 'powershell', pwsh: 'powershell', ps: 'powershell',
  json: 'json', jsonc: 'json', jsonl: 'json', ndjson: 'json', geojson: 'json', webmanifest: 'json',
  yaml: 'yaml', yml: 'yaml',
  toml: 'toml', ini: 'toml', cfg: 'toml', conf: 'toml', properties: 'toml', editorconfig: 'toml', gitconfig: 'toml',
  sql: 'sql', sqlite: 'sql', psql: 'sql', mysql: 'sql', postgres: 'sql', postgresql: 'sql', plsql: 'sql',
  css: 'css', scss: 'css', sass: 'css', less: 'css', postcss: 'css',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', xhtml: 'markup', plist: 'markup', xaml: 'markup',
  csproj: 'markup', vcxproj: 'markup', props: 'markup', targets: 'markup', resx: 'markup', axaml: 'markup',
  lua: 'lua', luau: 'lua',
  rb: 'ruby', ruby: 'ruby', rake: 'ruby', gemfile: 'ruby',
  php: 'php',
  diff: 'diff', patch: 'diff', udiff: 'diff',
};

/** The highlighter's name for a fence's language, or null if it has none. */
export function languageOf(lang: string): string | null {
  const l = lang.trim().toLowerCase().replace(/^\./, '');
  return ALIASES[l] ?? null;
}

/** The language of a file, from its name: "src/app.tsx" -> "js". */
export function languageOfFile(path: string): string | null {
  const name = (path.split(/[\\/]/).pop() ?? '').toLowerCase();
  if (name === 'dockerfile' || name === 'makefile' || name.startsWith('.env')) return 'shell';
  if (name === 'gemfile' || name === 'rakefile') return 'ruby';
  const dot = name.lastIndexOf('.');
  return dot < 0 ? null : languageOf(name.slice(dot + 1));
}

function diffTokens(code: string): Token[] {
  const out: Token[] = [];
  const lines = code.split('\n');
  lines.forEach((line, i) => {
    const kind: TokenKind = /^(\+\+\+|---|diff |index |@@)/.test(line)
      ? 'meta'
      : line.startsWith('+')
        ? 'added'
        : line.startsWith('-')
          ? 'removed'
          : 'plain';
    out.push({ text: i < lines.length - 1 ? `${line}\n` : line, kind });
  });
  return out;
}

const WORD = /[A-Za-z_$][\w$]*/y;
const SPACE = /\s+/y;
const compiled = new Map<string, { lang: Lang; rules: (Rule & { re: RegExp })[] }>();

function getLang(name: string) {
  let c = compiled.get(name);
  if (!c) {
    const lang = langs[name];
    c = { lang, rules: lang.rules.map((r) => ({ ...r, re: sticky(r.re) })) };
    compiled.set(name, c);
  }
  return c;
}

function classifyWord(w: string, lang: Lang, ctx: Ctx): TokenKind {
  const custom = lang.word?.(w, ctx);
  if (custom) return custom;
  const key = lang.caseInsensitive ? w.toLowerCase() : w;
  if (lang.constants?.has(w) || lang.constants?.has(key)) return 'constant';
  if (lang.keywords?.has(key)) return !lang.flatKeywords && CONTROL.has(key) ? 'control' : 'keyword';
  if (lang.builtinTypes?.has(w)) return 'type';
  const next = nextChar(ctx);
  if (lang.macros && ctx.src[ctx.end] === '!' && ctx.src[ctx.end + 1] !== '=') return 'func';
  if (next === '(') return 'func';
  if (ctx.prev === '.' || ctx.prev === '?.' || ctx.prev === '->') return 'property';
  if (/^[A-Z][a-z0-9]+[A-Za-z0-9]*$/.test(w)) return 'type';
  if (lang.keywords && /^[A-Z][A-Z0-9_]+$/.test(w) && w.length > 1) return 'constant';
  return lang.keywords && !lang.plainWords ? 'variable' : 'plain';
}

/**
 * Splits `code` into tokens for `lang` (a fence's language or a name from
 * `languageOf`). Unknown languages, and code over HIGHLIGHT_LIMIT, come back
 * as one plain token. Joining the tokens' text always gives back `code`.
 */
export function highlight(code: string, lang: string): Token[] {
  const name = languageOf(lang) ?? (langs[lang] || lang === 'diff' ? lang : null);
  if (!name || !code || code.length > HIGHLIGHT_LIMIT) return [{ text: code, kind: 'plain' }];
  if (name === 'diff') return diffTokens(code);
  try {
    return tokenize(code, name);
  } catch {
    return [{ text: code, kind: 'plain' }];
  }
}

function tokenize(src: string, name: string): Token[] {
  const { lang, rules } = getLang(name);
  const out: Token[] = [];
  const ctx: Ctx = { src, end: 0, prev: '', depth: 0, inTag: false, cmd: name === 'shell' };
  const push = (text: string, kind: TokenKind) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ text, kind });
  };
  let pos = 0;
  outer: while (pos < src.length) {
    SPACE.lastIndex = pos;
    const ws = SPACE.exec(src);
    if (ws) {
      push(ws[0], 'plain');
      if (name === 'shell' && ws[0].includes('\n')) ctx.cmd = true;
      if (ws[0].includes('\n')) ctx.prev = '\n';
      pos += ws[0].length;
      continue;
    }
    for (const rule of rules) {
      if (rule.when && !rule.when(ctx)) continue;
      rule.re.lastIndex = pos;
      const m = rule.re.exec(src);
      if (!m || !m[0]) continue;
      ctx.end = pos + m[0].length;
      const kind = typeof rule.kind === 'function' ? rule.kind(m[0], ctx) : rule.kind;
      if (kind === null) continue;
      if (typeof kind === 'string') push(m[0], kind);
      else for (const t of kind) push(t.text, t.kind);
      if (name === 'shell' && kind !== 'punct' && kind !== 'comment') ctx.cmd = false;
      ctx.prev = m[0];
      pos = ctx.end;
      continue outer;
    }
    WORD.lastIndex = pos;
    const w = WORD.exec(src);
    if (w) {
      ctx.end = pos + w[0].length;
      push(w[0], name === 'markup' ? 'plain' : classifyWord(w[0], lang, ctx));
      ctx.prev = w[0];
      pos = ctx.end;
      continue;
    }
    // Punctuation and anything else: one character at a time.
    const ch = src[pos];
    const two = src.slice(pos, pos + 2);
    if (two === '?.' || two === '->' || two === '::') {
      push(two, 'plain');
      ctx.prev = two;
      pos += 2;
      continue;
    }
    if (name === 'shell' && ch === '\n') ctx.cmd = true;
    push(ch, 'plain');
    ctx.prev = ch;
    pos++;
  }
  return out;
}

/**
 * Tokens for one line of a file, for diff views that draw a line at a time.
 * A line inside a block comment (" * text") is taken as a comment.
 */
export function highlightLine(line: string, lang: string | null): Token[] {
  if (!lang) return [{ text: line, kind: 'plain' }];
  const t = line.trimStart();
  if (lang !== 'markup' && (t.startsWith('* ') || t === '*' || t.startsWith('*/')) && /^\s*\*/.test(line)) {
    return [{ text: line, kind: 'comment' }];
  }
  return highlight(line, lang);
}
