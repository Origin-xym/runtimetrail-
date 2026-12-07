const LANGUAGE_BY_EXT = new Map(Object.entries({
  '.java': 'java', '.kt': 'kotlin', '.kts': 'kotlin', '.groovy': 'kotlin',
  '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js',
  '.ts': 'ts', '.tsx': 'ts', '.vue': 'ts',
  '.json': 'json', '.jsonc': 'json',
  '.css': 'css', '.scss': 'css', '.less': 'css', '.sass': 'css',
  '.sql': 'sql', '.py': 'python', '.go': 'go', '.rs': 'rust',
  '.cs': 'csharp', '.c': 'c', '.h': 'c', '.cpp': 'c', '.hpp': 'c', '.cc': 'c',
  '.html': 'markup', '.htm': 'markup', '.xml': 'markup', '.svg': 'markup', '.vue-html': 'markup',
  '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'toml',
  '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell', '.ps1': 'shell',
  '.md': 'markdown', '.markdown': 'markdown'
}));

const KEYWORDS = {
  java: words('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record sealed permits yield'),
  kotlin: words('package import class interface object fun val var if else when for while do return break continue try catch finally throw is as in out by constructor init this super null true false override open abstract sealed data enum companion suspend inline operator infix private public protected internal lateinit const vararg reified where typealias'),
  js: words('as async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield true false null undefined'),
  ts: words('as async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof interface implements let new of return set static super switch this throw try type typeof var void while with yield declare namespace abstract readonly public private protected override satisfies keyof infer is asserts never unknown any string number boolean object symbol bigint undefined true false null'),
  csharp: words('using namespace class interface struct enum public private protected internal static readonly const virtual override abstract sealed async await return if else for foreach while do switch case break continue try catch finally throw new this base null true false var void string int long double decimal bool object'),
  c: words('auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while true false null'),
  go: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil'),
  rust: words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while yield'),
  python: words('and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield True False None match case'),
  sql: words('select from where and or not null insert into values update set delete create table alter drop join left right inner outer on as group by order having limit offset distinct count sum avg min max case when then else end is in like between exists union all asc desc primary key foreign references default index view database if begin commit rollback'),
  css: words('important from to and not only screen print all'),
  yaml: words('true false null yes no on off'),
  toml: words('true false'),
  shell: words('if then else elif fi for while in do done case esac function return exit export local readonly set unset echo printf source alias'),
  markdown: words('true false null')
};

const CONSTANTS = new Set(['true', 'false', 'null', 'undefined', 'nil', 'NaN', 'Infinity', 'None', 'True', 'False']);

function words(text) {
  return new Set(text.split(/\s+/).filter(Boolean));
}

function languageFor(ext = '') {
  return LANGUAGE_BY_EXT.get(String(ext).toLowerCase()) || '';
}

function isIdentStart(ch) {
  return Boolean(ch) && /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch) {
  return Boolean(ch) && /[A-Za-z0-9_$]/.test(ch);
}

function isDigit(ch) {
  return Boolean(ch) && /[0-9]/.test(ch);
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function nextNonSpace(text, index) {
  let i = index;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return text[i] || '';
}

function push(out, type, text) {
  if (text) out.push({ type, text });
}

function consumeLineComment(text, start) {
  let i = start;
  while (i < text.length && text[i] !== '\n') i += 1;
  return i;
}

function consumeBlockComment(text, start, open, close) {
  const end = text.indexOf(close, start + open.length);
  return end === -1 ? text.length : end + close.length;
}

function consumeString(text, start, quote, allowNewline, triple = false) {
  const width = triple ? 3 : 1;
  let i = start + width;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (triple ? text.startsWith(quote.repeat(3), i) : text[i] === quote) {
      i += triple ? 3 : 1;
      return i;
    }
    if (!allowNewline && text[i] === '\n') return i;
    i += 1;
  }
  return i;
}

function tokenizeMarkup(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      const stop = end === -1 ? text.length : end + 3;
      push(out, 'comment', text.slice(i, stop));
      i = stop;
      continue;
    }
    if (text[i] !== '<') {
      let j = i;
      while (j < text.length && text[j] !== '<') j += 1;
      push(out, 'plain', text.slice(i, j));
      i = j;
      continue;
    }

    let j = i + 1;
    if (text[j] === '/') j += 1;
    if (text[j] === '!') {
      const end = text.indexOf('>', j);
      const stop = end === -1 ? text.length : end + 1;
      push(out, 'tag', text.slice(i, stop));
      i = stop;
      continue;
    }
    while (j < text.length && /[\w:.-]/.test(text[j])) j += 1;
    if (j === i + 1) {
      push(out, 'plain', text[i]);
      i += 1;
      continue;
    }
    push(out, 'plain', text.slice(i, i + 1 + (text[i + 1] === '/' ? 1 : 0)));
    push(out, 'tag', text.slice(i + 1 + (text[i + 1] === '/' ? 1 : 0), j));
    i = j;

    while (i < text.length && text[i] !== '>') {
      if (/\s/.test(text[i])) {
        let k = i;
        while (k < text.length && /\s/.test(text[k])) k += 1;
        push(out, 'plain', text.slice(i, k));
        i = k;
        continue;
      }
      if (text[i] === '"' || text[i] === "'") {
        const stop = consumeString(text, i, text[i], true);
        push(out, 'string', text.slice(i, stop));
        i = stop;
        continue;
      }
      if (isIdentStart(text[i])) {
        let k = i + 1;
        while (k < text.length && /[\w:.-]/.test(text[k])) k += 1;
        push(out, 'attr', text.slice(i, k));
        i = k;
        continue;
      }
      if (text.startsWith('/>', i)) {
        push(out, 'plain', '/>');
        i += 2;
        continue;
      }
      push(out, 'plain', text[i]);
      i += 1;
    }
    if (i < text.length && text[i] === '>') {
      push(out, 'plain', '>');
      i += 1;
    }
  }
  return out;
}

function tokenize(text, lang) {
  if (lang === 'markup') return tokenizeMarkup(text);
  const out = [];
  let i = 0;
  const cLike = ['java', 'kotlin', 'js', 'ts', 'csharp', 'c', 'go', 'rust', 'css', 'sql'].includes(lang);
  const hashComments = ['python', 'yaml', 'toml', 'shell'].includes(lang);
  const sqlComments = lang === 'sql';
  const atRules = ['java', 'kotlin', 'css', 'python'].includes(lang);

  while (i < text.length) {
    const ch = text[i];

    if (ch === '\n') {
      push(out, 'plain', '\n');
      i += 1;
      continue;
    }
    if (cLike && text.startsWith('//', i)) {
      const stop = consumeLineComment(text, i);
      push(out, 'comment', text.slice(i, stop));
      i = stop;
      continue;
    }
    if (sqlComments && text.startsWith('--', i)) {
      const stop = consumeLineComment(text, i);
      push(out, 'comment', text.slice(i, stop));
      i = stop;
      continue;
    }
    if (hashComments && ch === '#') {
      const stop = consumeLineComment(text, i);
      push(out, 'comment', text.slice(i, stop));
      i = stop;
      continue;
    }
    if (cLike && text.startsWith('/*', i)) {
      const stop = consumeBlockComment(text, i, '/*', '*/');
      push(out, 'comment', text.slice(i, stop));
      i = stop;
      continue;
    }

    if (atRules && ch === '@') {
      let j = i + 1;
      while (j < text.length && /[\w-]/.test(text[j])) j += 1;
      if (j > i + 1) {
        push(out, 'annotation', text.slice(i, j));
        i = j;
        continue;
      }
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      const triple = (lang === 'java' || lang === 'python') && text.startsWith(ch.repeat(3), i);
      const template = lang === 'js' || lang === 'ts';
      if (ch === '`' && !template) {
        push(out, 'plain', ch);
        i += 1;
        continue;
      }
      const stop = consumeString(text, i, ch, triple || ch === '`', triple);
      const isJsonKey = lang === 'json' && nextNonSpace(text, stop) === ':';
      push(out, isJsonKey ? 'property' : 'string', text.slice(i, stop));
      i = stop;
      continue;
    }

    if (isDigit(ch) || (ch === '.' && isDigit(text[i + 1]))) {
      let j = i + 1;
      while (j < text.length && /[0-9a-fA-FxX._]/.test(text[j])) j += 1;
      push(out, 'number', text.slice(i, j));
      i = j;
      continue;
    }

    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < text.length && isIdentPart(text[j])) j += 1;
      if (['css', 'yaml', 'toml'].includes(lang)) {
        while (j < text.length && text[j] === '-') j += 1;
        while (j < text.length && isIdentPart(text[j])) j += 1;
      }
      const word = text.slice(i, j);
      const next = nextNonSpace(text, j);
      const lower = word.toLowerCase();
      let type = 'plain';
      if (CONSTANTS.has(word)) {
        type = 'constant';
      } else if (KEYWORDS[lang] && KEYWORDS[lang].has(lang === 'sql' ? lower : word)) {
        type = 'keyword';
      } else if (['css', 'yaml', 'toml'].includes(lang) && next === ':') {
        type = 'property';
      } else if (/^[A-Z]/.test(word)) {
        type = 'type';
      } else if (next === '(') {
        type = 'function';
      }
      push(out, type, word);
      i = j;
      continue;
    }

    push(out, 'plain', ch);
    i += 1;
  }
  return out;
}

function renderLine(segments) {
  if (!segments.length) return ' ';
  return segments.map((segment) => (
    segment.type === 'plain'
      ? escapeHtml(segment.text)
      : `<span class="tok-${segment.type}">${escapeHtml(segment.text)}</span>`
  )).join('');
}

/**
 * 将源码切成按行的高亮 HTML，保持和 `content.split(/\r?\n/)` 相同的行数。
 * 未识别的扩展名走纯文本转义，不会把源码直接注入 DOM。
 */
export function highlightLines(content, ext = '') {
  const lang = languageFor(ext);
  const source = String(content == null ? '' : content).replace(/\r\n?/g, '\n');
  if (!lang) return source.split('\n').map((line) => escapeHtml(line) || ' ');

  const tokens = tokenize(source, lang);
  const lines = [];
  let current = [];
  for (const token of tokens) {
    const parts = token.text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        lines.push(current);
        current = [];
      }
      if (parts[i]) current.push({ type: token.type, text: parts[i] });
    }
  }
  lines.push(current);
  return lines.map(renderLine);
}
