/**
 * 静态索引：补探针拿不到的信息。
 *
 * 当前覆盖：
 *   1. Java: `全限定类名#方法名` -> 文件 + 声明行号（跳源码的主键）
 *   2. Vue / JS / TS: 组件名 -> 文件；handler 名 -> 行号；emit('xxx') -> 行号
 *   3. Python: `模块路径#函数名` / `模块路径.类名#方法名` -> 文件 + 声明行号
 *
 * 不追求完整语义分析。行号只需要「跳过去能看见声明」，所以用轻量词法扫描，
 * 不用 tree-sitter，避免引入原生依赖和编译成本。
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

import { normalizeSymbol, parseSymbol } from '@xunji/protocol';
import type { IndexStatus, SourceLocation } from '@xunji/protocol';

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.idea',
  '.vscode',
  'target',
  'dist',
  'build',
  'out',
  'coverage',
  'logs',
  'edge-profile',
  '.gradle',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'site-packages',
  'vendor'
]);

const SOURCE_EXT = new Set([
  '.java',
  '.vue',
  '.js',
  '.cjs',
  '.ts',
  '.mjs',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
  '.py',
  '.go',
  '.rs',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hpp',
  '.hh'
]);

/** 索引时保留每个文件所属的根目录，Python 模块名要靠它算相对路径 */
interface IndexFile {
  file: string;
  root: string;
}
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 40_000;

interface TypeDecl {
  name: string;
  fqcn: string;
  kind: string;
  declIndex: number;
  braceIndex: number;
  closeIndex: number;
  bodyDepth: number;
  parent: TypeDecl | null;
}

interface CachedText {
  text: string;
  lines: string[];
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts: number[], index: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= index) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

/** 从 `{` 位置开始找配对的 `}`，跳过字符串与注释，返回结束行 */
function blockEndLine(text: string, starts: number[], fromIndex: number): number {
  let depth = 0;
  let started = false;
  let quote: string | null = null;
  let lineComment = false;
  let blockComment = false;
  for (let i = fromIndex; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1];
    if (lineComment) {
      if (c === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (c === '*' && n === '/') {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (c === '\\') {
        i += 1;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') {
      lineComment = true;
      i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      blockComment = true;
      i += 1;
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') {
      quote = c;
      continue;
    }
    if (c === '{') {
      depth += 1;
      started = true;
      continue;
    }
    if (c === '}') {
      depth -= 1;
      if (started && depth === 0) return lineAt(starts, i);
    }
  }
  return lineAt(starts, fromIndex);
}

/** 把注释、字符串、字符字面量替换为空格，保留换行和位置，便于正则/括号扫描 */
function maskJava(src: string): string {
  const out = src.split('');
  let i = 0;
  let state: 'code' | 'line' | 'block' | 'str' | 'char' = 'code';

  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];

    if (state === 'code') {
      if (c === '/' && n === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        state = 'line';
        continue;
      }
      if (c === '/' && n === '*') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        state = 'block';
        continue;
      }
      if (c === '"') {
        out[i] = ' ';
        i += 1;
        state = 'str';
        continue;
      }
      if (c === "'") {
        out[i] = ' ';
        i += 1;
        state = 'char';
        continue;
      }
      i += 1;
      continue;
    }

    if (state === 'line') {
      if (c === '\n') state = 'code';
      else out[i] = ' ';
      i += 1;
      continue;
    }

    if (state === 'block') {
      if (c === '*' && n === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        state = 'code';
        continue;
      }
      if (c !== '\n') out[i] = ' ';
      i += 1;
      continue;
    }

    // string / char
    if (c === '\\') {
      out[i] = ' ';
      if (i + 1 < src.length && src[i + 1] !== '\n') out[i + 1] = ' ';
      i += 2;
      continue;
    }
    if ((state === 'str' && c === '"') || (state === 'char' && c === "'")) {
      out[i] = ' ';
      i += 1;
      state = 'code';
      continue;
    }
    if (c !== '\n') out[i] = ' ';
    i += 1;
  }

  return out.join('');
}

function bracePairs(masked: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === '{') stack.push(i);
    else if (c === '}') {
      const open = stack.pop();
      if (open != null) pairs.set(open, i);
    }
  }
  return pairs;
}

function findNext(masked: string, ch: string, from: number): number {
  return masked.indexOf(ch, from);
}

function isIdentChar(c: string | undefined): boolean {
  return !!c && /[A-Za-z0-9_$]/.test(c);
}

const JAVA_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'synchronized',
  'try',
  'return',
  'throw',
  'new',
  'do',
  'else',
  'assert',
  'case',
  'this',
  'super',
  'yield',
  'when'
]);

function skipWsBack(text: string, i: number): number {
  let j = i;
  while (j >= 0 && /\s/.test(text[j])) j -= 1;
  return j;
}

function parseJava(
  file: string,
  text: string,
  javaSymbols: Map<string, SourceLocation>,
  javaClasses: Map<string, SourceLocation>,
  simpleClasses: Map<string, SourceLocation | null>
): void {
  const masked = maskJava(text);
  const starts = lineStarts(text);
  const pairs = bracePairs(masked);

  const pkgMatch = /^\s*package\s+([\w.]+)\s*;/m.exec(masked);
  const pkg = pkgMatch ? pkgMatch[1] : '';

  const typeRe = /\b(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/g;
  const decls: TypeDecl[] = [];
  let match: RegExpExecArray | null;

  while ((match = typeRe.exec(masked))) {
    const kind = match[1];
    const name = match[2];
    const braceIndex = findNext(masked, '{', match.index + match[0].length);
    if (braceIndex < 0) continue;
    const closeIndex = pairs.get(braceIndex);
    if (closeIndex == null) continue;

    const parent =
      decls
        .filter((d) => d.braceIndex < match!.index && d.closeIndex > match!.index)
        .sort((a, b) => b.braceIndex - a.braceIndex)[0] || null;

    const fqcn = parent ? `${parent.fqcn}.${name}` : pkg ? `${pkg}.${name}` : name;

    decls.push({
      name,
      fqcn,
      kind,
      declIndex: match.index,
      braceIndex,
      closeIndex,
      bodyDepth: 0,
      parent
    });
  }

  if (decls.length === 0) return;

  const byBrace = new Map<number, TypeDecl>();
  for (const d of decls) {
    byBrace.set(d.braceIndex, d);
    const loc: SourceLocation = {
      file,
      line: lineAt(starts, d.declIndex),
      endLine: lineAt(starts, d.closeIndex),
      kind: 'class'
    };
    javaClasses.set(d.fqcn, loc);
    const simple = d.name;
    if (!simpleClasses.has(simple)) simpleClasses.set(simple, loc);
    else if (simpleClasses.get(simple)?.file !== file) simpleClasses.set(simple, null);
  }

  // 一次扫描：维护花括号深度，识别类型体内的「方法声明」
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === '{') {
      depth += 1;
      const type = byBrace.get(i);
      if (type) type.bodyDepth = depth;
      continue;
    }
    if (c === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (c !== '(') continue;

    const end = skipWsBack(masked, i - 1);
    let start = end;
    while (start >= 0 && isIdentChar(masked[start])) start -= 1;
    const name = masked.slice(start + 1, end + 1);
    if (!name) continue;
    if (JAVA_KEYWORDS.has(name)) continue;

    const prev = skipWsBack(masked, start);
    if (prev < 0) continue;
    const prevChar = masked[prev];
    if (prevChar === '@') continue;
    // 方法声明前必须是返回类型 / 修饰符（标识符、>、]、?），
    // 这样能排除字段初始化里的 `new Foo(`、`obj.call(`、`= compute(`。
    if (!/[\w$>\]]/.test(prevChar)) continue;

    // 排除 `new Foo(`：往前看一个单词
    const beforeWordEnd = skipWsBack(masked, prev);
    let beforeWordStart = beforeWordEnd;
    while (beforeWordStart >= 0 && isIdentChar(masked[beforeWordStart])) beforeWordStart -= 1;
    const beforeWord = masked.slice(beforeWordStart + 1, beforeWordEnd + 1);
    if (beforeWord === 'new') continue;

    const enclosing = decls
      .filter((d) => d.braceIndex < i && d.closeIndex > i)
      .sort((a, b) => b.braceIndex - a.braceIndex)[0];
    if (!enclosing) continue;
    if (depth !== enclosing.bodyDepth) continue;

    // 找到配对的右括号，确认后面是 `{`、`;` 或 throws
    let paren = 1;
    let k = i + 1;
    for (; k < masked.length; k++) {
      if (masked[k] === '(') paren += 1;
      else if (masked[k] === ')') {
        paren -= 1;
        if (paren === 0) break;
      }
    }
    if (paren !== 0) continue;

    let after = skipWsForward(masked, k + 1);
    if (masked.startsWith('throws', after)) {
      while (after < masked.length && masked[after] !== '{' && masked[after] !== ';') after += 1;
    }
    const afterChar = masked[after];
    if (afterChar !== '{' && afterChar !== ';') continue;

    const isConstructor = name === enclosing.name;
    const methodKey = isConstructor ? '<init>' : name;
    const symbol = `${enclosing.fqcn}#${methodKey}`;
    const startLine = lineAt(starts, start + 1);
    const bodyClose = afterChar === '{' ? pairs.get(after) : undefined;
    const endLine = bodyClose != null ? lineAt(starts, bodyClose) : startLine;
    if (!javaSymbols.has(symbol)) {
      javaSymbols.set(symbol, { file, line: startLine, endLine, kind: 'method' });
    }
  }
}

function skipWsForward(text: string, i: number): number {
  let j = i;
  while (j < text.length && /\s/.test(text[j])) j += 1;
  return j;
}

/**
 * Python 词法遮蔽：注释、单/双引号、三引号字符串替换为空格。
 * 保留换行和字符位置，后面按行扫描只看「代码骨架」。
 */
function maskPython(src: string): string {
  const out = src.split('');
  let i = 0;
  let state: 'code' | 'line' | 'sq' | 'dq' | 'tsq' | 'tdq' = 'code';

  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    const n2 = src[i + 2];

    if (state === 'code') {
      if (c === '#') {
        out[i] = ' ';
        i += 1;
        state = 'line';
        continue;
      }
      if (c === '"' && n === '"' && n2 === '"') {
        out[i] = ' ';
        out[i + 1] = ' ';
        out[i + 2] = ' ';
        i += 3;
        state = 'tdq';
        continue;
      }
      if (c === "'" && n === "'" && n2 === "'") {
        out[i] = ' ';
        out[i + 1] = ' ';
        out[i + 2] = ' ';
        i += 3;
        state = 'tsq';
        continue;
      }
      if (c === '"') {
        out[i] = ' ';
        i += 1;
        state = 'dq';
        continue;
      }
      if (c === "'") {
        out[i] = ' ';
        i += 1;
        state = 'sq';
        continue;
      }
      i += 1;
      continue;
    }

    if (state === 'line') {
      if (c === '\n') state = 'code';
      else out[i] = ' ';
      i += 1;
      continue;
    }

    if (state === 'sq' || state === 'dq') {
      if (c === '\\') {
        out[i] = ' ';
        if (i + 1 < src.length && src[i + 1] !== '\n') out[i + 1] = ' ';
        i += 2;
        continue;
      }
      if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"')) {
        out[i] = ' ';
        i += 1;
        state = 'code';
        continue;
      }
      if (c === '\n') {
        // 单行字符串不允许跨行，容错回到 code
        state = 'code';
        i += 1;
        continue;
      }
      out[i] = ' ';
      i += 1;
      continue;
    }

    // 三引号字符串
    const close = state === 'tsq' ? "'''" : '"""';
    if (c === '\\') {
      out[i] = ' ';
      if (i + 1 < src.length && src[i + 1] !== '\n') out[i + 1] = ' ';
      i += 2;
      continue;
    }
    if (src.startsWith(close, i)) {
      out[i] = ' ';
      out[i + 1] = ' ';
      out[i + 2] = ' ';
      i += 3;
      state = 'code';
      continue;
    }
    if (c !== '\n') out[i] = ' ';
    i += 1;
  }

  return out.join('');
}

/** 用相对 root 的路径推模块名：collector-py/core/scheduler.py -> collector-py.core.scheduler */
function pythonModuleName(root: string, file: string): string {
  let rel = path.relative(root, file).replace(/\\/g, '/');
  rel = rel.replace(/\.py$/i, '');
  const segs = rel.split('/');
  if (segs[segs.length - 1] === '__init__') segs.pop();
  return segs.join('.');
}

/**
 * 启动方式不同会让模块名多出 collector-py / src / backend 这类目录前缀。
 * 同时注册几种后缀别名，探针按真实模块名上报时也能命中。
 */
function pythonModuleAliases(module: string): string[] {
  const segs = module.split('.').filter(Boolean);
  const out = new Set<string>([module]);
  if (segs.length > 1) {
    out.add(segs.slice(1).join('.'));
    out.add(segs[segs.length - 1]);
  }
  if (segs.length > 2) {
    out.add(segs.slice(-2).join('.'));
    out.add(segs.slice(0, 2).join('.'));
  }
  return [...out];
}

/** 与运行时探针保持一致的符号格式：module.A.B#method / module#func */
function pythonKey(module: string, scope: string, func: string): string {
  return scope ? `${module}.${scope}#${func}` : `${module}#${func}`;
}

function parsePython(
  file: string,
  root: string,
  text: string,
  symbols: Map<string, SourceLocation>,
  classes: Map<string, SourceLocation>,
  simpleClasses: Map<string, SourceLocation | null>
): void {
  const masked = maskPython(text);
  const lines = masked.split(/\r?\n/);
  const module = pythonModuleName(root, file);
  const aliases = pythonModuleAliases(module);

  const classStack: Array<{ indent: number; name: string }> = [];
  const funcStack: Array<{ indent: number; name: string }> = [];

  const register = (qualParts: string[], func: string, loc: SourceLocation): void => {
    const scope = qualParts.join('.');
    for (const alias of aliases) {
      const key = pythonKey(alias, scope, func);
      if (!symbols.has(key)) symbols.set(key, loc);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    const indent = line.length - line.trimStart().length;
    while (classStack.length > 0 && indent <= classStack[classStack.length - 1].indent) classStack.pop();
    while (funcStack.length > 0 && indent <= funcStack[funcStack.length - 1].indent) funcStack.pop();

    const classMatch = /^\s*class\s+([A-Za-z_]\w*)/.exec(line);
    if (classMatch) {
      const name = classMatch[1];
      classStack.push({ indent, name });
      const parts: string[] = [];
      for (const c of classStack) parts.push(c.name);
      const fq = parts.join('.');
      const loc: SourceLocation = { file, line: i + 1, kind: 'class' };
      for (const alias of aliases) {
        const key = alias ? `${alias}.${fq}` : fq;
        if (!classes.has(key)) classes.set(key, loc);
      }
      const simple = name;
      if (!simpleClasses.has(simple)) simpleClasses.set(simple, loc);
      else if (simpleClasses.get(simple)?.file !== file) simpleClasses.set(simple, null);
      continue;
    }

    const defMatch = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    if (!defMatch) continue;

    const name = defMatch[1];
    const qualParts: string[] = [];
    if (classStack.length > 0) qualParts.push(classStack.map((c) => c.name).join('.'));
    for (const f of funcStack) qualParts.push(f.name);

    const loc: SourceLocation = { file, line: i + 1, kind: 'method' };
    register(qualParts, name, loc);
    funcStack.push({ indent, name });
  }
}

function extractScript(text: string): { script: string; offset: number } {
  const m = /<script[^>]*>([\s\S]*?)<\/script>/i.exec(text);
  if (!m) return { script: text, offset: 0 };
  const start = (m.index ?? 0) + m[0].indexOf(m[1]);
  return { script: m[1], offset: start };
}

function componentName(text: string, file: string): string {
  const { script } = extractScript(text);
  const defineOptions = /defineOptions\s*\(\s*\{[\s\S]{0,400}?name\s*:\s*['"]([\w$-]+)['"]/.exec(script);
  if (defineOptions) return defineOptions[1];
  const exportDefault = /export\s+default\s*\{[\s\S]{0,600}?name\s*:\s*['"]([\w$-]+)['"]/.exec(script);
  if (exportDefault) return exportDefault[1];
  const defineComponent = /defineComponent\s*\(\s*\{[\s\S]{0,400}?name\s*:\s*['"]([\w$-]+)['"]/.exec(script);
  if (defineComponent) return defineComponent[1];
  return path.basename(file).replace(/\.\w+$/, '');
}

/* ------------------------------------------------------------------ *
 * Node / Go / Rust / C·C++：相对路径命名空间 + # 函数名
 * 探针只保证「能拿到符号」，行号靠这里按后缀匹配兜底。
 * ------------------------------------------------------------------ */

/** 在 maskJava 之前先把反引号字符串（Go 原始串 / JS 模板串）遮掉 */
function maskCode(src: string): string {
  const buf = src.split('');
  let i = 0;
  while (i < src.length) {
    if (src[i] === '`') {
      buf[i] = ' ';
      i += 1;
      while (i < src.length && src[i] !== '`') {
        if (src[i] !== '\n') buf[i] = ' ';
        i += 1;
      }
      if (i < src.length) {
        buf[i] = ' ';
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return maskJava(buf.join(''));
}

function relNoExt(root: string, file: string): string {
  const rel = path.relative(root, file).split(path.sep).join('/');
  return rel.replace(/\.[^./]+$/, '');
}

/** 注册完整路径 + 末尾 1~3 段，容忍 crate / 子包前缀差异 */
function codeAliases(rel: string): string[] {
  const segs = rel.split('/').filter(Boolean);
  const out = new Set<string>([rel]);
  for (const n of [3, 2, 1]) {
    if (segs.length > n) out.add(segs.slice(-n).join('/'));
  }
  return [...out];
}

type SymbolMap = Map<string, SourceLocation>;
type ClassMap = Map<string, SourceLocation | null>;

function putSymbol(map: SymbolMap, key: string, loc: SourceLocation): void {
  if (!map.has(key)) map.set(key, loc);
}

function depthDelta(line: string): number {
  let d = 0;
  for (const c of line) {
    if (c === '{') d += 1;
    else if (c === '}') d -= 1;
  }
  return d;
}

const CODE_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'function',
  'sizeof',
  'else',
  'do',
  'try',
  'new',
  'delete',
  'throw'
]);

function parseJs(
  file: string,
  root: string,
  text: string,
  symbols: SymbolMap,
  classes: SymbolMap,
  simpleClasses: ClassMap
): void {
  const masked = maskCode(text);
  const lines = masked.split(/\r?\n/);
  const rel = relNoExt(root, file);
  const aliases = codeAliases(rel);

  let currentClass: string | null = null;
  let classDepth = 0;
  let depth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const classMatch = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (classMatch) {
      currentClass = classMatch[1];
      classDepth = depth;
      const loc: SourceLocation = { file, line: i + 1, kind: 'class' };
      for (const alias of aliases) putSymbol(classes, `${alias}.${currentClass}`, loc);
      if (!simpleClasses.has(currentClass)) simpleClasses.set(currentClass, loc);
      else if (simpleClasses.get(currentClass)?.file !== file) simpleClasses.set(currentClass, null);
    }

    const fnMatch =
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line) ||
      /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\()/.exec(line);
    if (fnMatch && !CODE_KEYWORDS.has(fnMatch[1])) {
      const loc: SourceLocation = { file, line: i + 1, kind: 'method' };
      for (const alias of aliases) putSymbol(symbols, `${alias}#${fnMatch[1]}`, loc);
    }

    if (currentClass) {
      const methodMatch =
        /^\s+(?:static\s+|async\s+|get\s+|set\s+|\*\s*)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/.exec(line);
      if (methodMatch && !CODE_KEYWORDS.has(methodMatch[1]) && methodMatch[1] !== 'constructor') {
        const loc: SourceLocation = { file, line: i + 1, kind: 'method' };
        for (const alias of aliases) putSymbol(symbols, `${alias}.${currentClass}#${methodMatch[1]}`, loc);
      }
    }

    depth += depthDelta(line);
    if (currentClass && depth <= classDepth && line.includes('}')) currentClass = null;
  }
}

function parseGo(
  file: string,
  root: string,
  text: string,
  symbols: SymbolMap,
  classes: SymbolMap,
  simpleClasses: ClassMap
): void {
  const masked = maskCode(text);
  const lines = masked.split(/\r?\n/);
  const relDir = relNoExt(root, file).split('/').slice(0, -1).join('/') || 'main';
  const aliases = codeAliases(relDir);

  let pkg = relDir.split('/').pop() || 'main';
  const pkgMatch = /^\s*package\s+([A-Za-z_]\w*)/m.exec(masked);
  if (pkgMatch) pkg = pkgMatch[1];

  const pkgAliases = new Set<string>([...aliases, pkg]);

  const put = (scope: string, name: string, loc: SourceLocation): void => {
    for (const alias of pkgAliases) putSymbol(symbols, scope ? `${alias}.${scope}#${name}` : `${alias}#${name}`, loc);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const typeMatch = /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/.exec(line);
    if (typeMatch) {
      const loc: SourceLocation = { file, line: i + 1, kind: 'class' };
      for (const alias of pkgAliases) putSymbol(classes, `${alias}.${typeMatch[1]}`, loc);
      if (!simpleClasses.has(typeMatch[1])) simpleClasses.set(typeMatch[1], loc);
      else if (simpleClasses.get(typeMatch[1])?.file !== file) simpleClasses.set(typeMatch[1], null);
      continue;
    }

    const methodMatch = /^\s*func\s+\(\s*\w+\s+\*?([A-Za-z_]\w*)\s*\)\s*([A-Za-z_]\w*)\s*\(/.exec(line);
    if (methodMatch) {
      put(methodMatch[1], methodMatch[2], { file, line: i + 1, kind: 'method' });
      continue;
    }

    const fnMatch = /^\s*func\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    if (fnMatch) put('', fnMatch[1], { file, line: i + 1, kind: 'method' });
  }
}

function parseRust(
  file: string,
  root: string,
  text: string,
  symbols: SymbolMap,
  classes: SymbolMap,
  simpleClasses: ClassMap
): void {
  const masked = maskCode(text);
  const lines = masked.split(/\r?\n/);
  const rel = relNoExt(root, file);
  const aliases = codeAliases(rel);

  let implType: string | null = null;
  let implDepth = 0;
  let depth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const implMatch = /^\s*impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<>,\s]*?\s+for\s+)?([A-Za-z_]\w*)/.exec(line);
    if (implMatch) {
      implType = implMatch[1];
      implDepth = depth;
    }

    const fnMatch = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:const\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/.exec(line);
    if (fnMatch) {
      const loc: SourceLocation = { file, line: i + 1, kind: 'method' };
      for (const alias of aliases) {
        putSymbol(symbols, implType ? `${alias}.${implType}#${fnMatch[1]}` : `${alias}#${fnMatch[1]}`, loc);
      }
    }

    const structMatch = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(line);
    if (structMatch) {
      const loc: SourceLocation = { file, line: i + 1, kind: 'class' };
      for (const alias of aliases) putSymbol(classes, `${alias}.${structMatch[1]}`, loc);
      if (!simpleClasses.has(structMatch[1])) simpleClasses.set(structMatch[1], loc);
      else if (simpleClasses.get(structMatch[1])?.file !== file) simpleClasses.set(structMatch[1], null);
    }

    depth += depthDelta(line);
    if (implType && depth <= implDepth && line.includes('}')) implType = null;
  }
}

function parseNative(
  file: string,
  root: string,
  text: string,
  symbols: SymbolMap,
  classes: SymbolMap,
  simpleClasses: ClassMap
): void {
  const masked = maskCode(text);
  const lines = masked.split(/\r?\n/);
  const rel = relNoExt(root, file);
  const aliases = codeAliases(rel);

  const fnRe =
    /^\s*(?:[A-Za-z_][\w:<>,\[\]\*&\s]*?\s+)?([A-Za-z_]\w*(?:::[A-Za-z_~]\w*)?)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?\{/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const m = fnRe.exec(line);
    if (!m) continue;
    const raw = m[1];
    const name = raw.includes('::') ? raw.split('::').pop()! : raw;
    if (CODE_KEYWORDS.has(name)) continue;

    const loc: SourceLocation = { file, line: i + 1, kind: 'method' };
    for (const alias of aliases) {
      if (raw.includes('::')) {
        putSymbol(symbols, `${alias}.${raw.replace('::', '.')}#${name}`, loc);
        // C/C++ 探针拿到的是 __func__，只有方法名，补一条裸名别名
        putSymbol(symbols, `${alias}#${name}`, loc);
      } else {
        putSymbol(symbols, `${alias}#${name}`, loc);
      }
    }
  }
}


export class StaticIndex {
  roots: string[] = [];
  builtAt = 0;
  fileCount = 0;
  error: string | null = null;

  private javaSymbols = new Map<string, SourceLocation>();
  private javaClasses = new Map<string, SourceLocation>();
  private pythonSymbols = new Map<string, SourceLocation>();
  private pythonClasses = new Map<string, SourceLocation>();
  private codeSymbols = new Map<string, SourceLocation>();
  private codeClasses = new Map<string, SourceLocation>();
  private simpleClasses = new Map<string, SourceLocation | null>();
  private components = new Map<string, SourceLocation>();
  private textCache = new Map<string, CachedText>();

  constructor(roots: string[] = []) {
    this.roots = [...new Set(roots.map((r) => path.resolve(r)))];
  }

  setRoots(roots: string[]): void {
    this.roots = [...new Set(roots.map((r) => path.resolve(r)))];
  }

  addRoot(root: string): void {
    const abs = path.resolve(root);
    if (!this.roots.includes(abs)) this.roots.push(abs);
  }

  get built(): boolean {
    return this.builtAt > 0;
  }

  async rebuild(): Promise<IndexStatus> {
    const javaSymbols = new Map<string, SourceLocation>();
    const javaClasses = new Map<string, SourceLocation>();
    const pythonSymbols = new Map<string, SourceLocation>();
    const pythonClasses = new Map<string, SourceLocation>();
    const codeSymbols = new Map<string, SourceLocation>();
    const codeClasses = new Map<string, SourceLocation>();
    const simpleClasses = new Map<string, SourceLocation | null>();
    const components = new Map<string, SourceLocation>();

    const files: IndexFile[] = [];
    for (const root of this.roots) {
      await this.collectFiles(root, root, files, 0);
      if (files.length >= MAX_FILES) break;
    }

    this.textCache.clear();

    let cursor = 0;
    const workers = Array.from({ length: Math.min(8, Math.max(1, files.length)) }, async () => {
      while (cursor < files.length) {
        const entry = files[cursor++];
        if (!entry) return;
        const file = entry.file;
        try {
          const text = await this.readText(file);
          const ext = path.extname(file).toLowerCase();
          if (ext === '.java') {
            parseJava(file, text, javaSymbols, javaClasses, simpleClasses);
          } else if (ext === '.py') {
            parsePython(file, entry.root, text, pythonSymbols, pythonClasses, simpleClasses);
          } else if (ext === '.go') {
            parseGo(file, entry.root, text, codeSymbols, codeClasses, simpleClasses);
          } else if (ext === '.rs') {
            parseRust(file, entry.root, text, codeSymbols, codeClasses, simpleClasses);
          } else if (ext === '.c' || ext === '.cc' || ext === '.cpp' || ext === '.cxx' || ext === '.h' || ext === '.hpp' || ext === '.hh') {
            parseNative(file, entry.root, text, codeSymbols, codeClasses, simpleClasses);
          } else if (
            ext === '.vue' ||
            ext === '.js' ||
            ext === '.cjs' ||
            ext === '.ts' ||
            ext === '.mjs' ||
            ext === '.mts' ||
            ext === '.cts' ||
            ext === '.jsx' ||
            ext === '.tsx'
          ) {
            if (ext !== '.vue') parseJs(file, entry.root, text, codeSymbols, codeClasses, simpleClasses);
            const name = componentName(text, file);
            if (!components.has(name)) components.set(name, { file, line: 1 });
            const base = path.basename(file).replace(/\.\w+$/, '');
            if (base !== name && !components.has(base)) components.set(base, { file, line: 1 });
          }
        } catch {
          // 单个文件失败不影响整体索引
        }
      }
    });
    await Promise.all(workers);

    this.javaSymbols = javaSymbols;
    this.javaClasses = javaClasses;
    this.pythonSymbols = pythonSymbols;
    this.pythonClasses = pythonClasses;
    this.codeSymbols = codeSymbols;
    this.codeClasses = codeClasses;
    this.simpleClasses = simpleClasses;
    this.components = components;
    this.fileCount = files.length;
    this.builtAt = Date.now();
    this.error = null;

    return this.status();
  }

  status(): IndexStatus {
    return {
      roots: this.roots,
      builtAt: this.builtAt,
      files: this.fileCount,
      javaSymbols: this.javaSymbols.size,
      javaClasses: this.javaClasses.size,
      pythonSymbols: this.pythonSymbols.size,
      codeSymbols: this.codeSymbols.size,
      components: this.components.size,
      error: this.error
    };
  }

  /** symbol -> 文件 + 行号。找不到返回 null。 */
  resolveSymbol(symbol: string): SourceLocation | null {
    const normalized = normalizeSymbol(symbol);
    if (!normalized) return null;

    const exact = this.javaSymbols.get(normalized);
    if (exact) return exact;

    const pyExact = this.pythonSymbols.get(normalized);
    if (pyExact) return pyExact;

    const codeExact = this.codeSymbols.get(normalized);
    if (codeExact) return codeExact;

    // Node / Go / Rust / C：路径前缀差异（crate 目录、启动目录）按 / 逐段剥掉再查
    {
      const hash = normalized.indexOf('#');
      if (hash > 0) {
        const filePart = normalized.slice(0, hash);
        const rest = normalized.slice(hash);
        if (filePart.includes('/')) {
          const segs = filePart.split('/');
          for (let i = 1; i < segs.length; i++) {
            const hit = this.codeSymbols.get(segs.slice(i).join('/') + rest);
            if (hit) return hit;
          }
        }
      }
    }

    // Node / Go / Rust / C：路径前缀差异（crate 目录、启动目录）逐段剥掉再查
    const codeParsed = parseSymbol(normalized);
    if (codeParsed.className && codeParsed.methodName) {
      const parts = codeParsed.className.split('.');
      for (let i = 1; i < parts.length; i++) {
        const hit = this.codeSymbols.get(`${parts.slice(i).join('.')}#${codeParsed.methodName}`);
        if (hit) return hit;
      }
      const codeClass = this.codeClasses.get(codeParsed.className);
      if (codeClass) return codeClass;
    }

    // Python 的模块名前缀随启动方式变化（collector-py.core vs core），逐段剥掉再查
    const pyParsed = parseSymbol(normalized);
    if (pyParsed.className && pyParsed.methodName) {
      const parts = pyParsed.className.split('.');
      for (let i = 1; i < parts.length; i++) {
        const hit = this.pythonSymbols.get(`${parts.slice(i).join('.')}#${pyParsed.methodName}`);
        if (hit) return hit;
      }
    }
    // 方法没有声明时退到类声明行
    if (pyParsed.className) {
      const pyClass = this.pythonClasses.get(pyParsed.className);
      if (pyClass) return pyClass;
    }

    // 嵌套类：Agent 给 Outer$Inner#m，源码索引是 Outer.Inner#m
    if (normalized.includes('$')) {
      const alt = normalized.replace(/\$([A-Za-z_$][\w$]*)/g, '.$1');
      const hit = this.javaSymbols.get(alt);
      if (hit) return hit;
    }

    const { className, methodName } = parseSymbol(normalized);
    if (!className || !methodName) return null;

    // 简单类名唯一时兜底（源码里包名可能被裁剪或代理改写）
    const simple = className.split('.').pop() || className;
    if (this.simpleClasses.get(simple)) {
      for (const [key, loc] of this.javaSymbols) {
        const parsed = parseSymbol(key);
        if (
          parsed.methodName === methodName &&
          (parsed.className === className || parsed.className.endsWith('.' + simple))
        ) {
          return loc;
        }
      }
    }

    // MyBatis-Plus BaseMapper 等继承方法没有项目内声明：退到接口/类的声明行，
    // 至少能跳到「这个 mapper 在哪」，比完全无定位更有用。
    const classLoc = this.javaClasses.get(className);
    if (classLoc) return classLoc;
    const simpleLoc = this.simpleClasses.get(simple);
    if (simpleLoc) return simpleLoc;

    return null;
  }

  resolveClass(className: string): SourceLocation | null {
    return this.javaClasses.get(className) || null;
  }

  resolveComponent(name: string): SourceLocation | null {
    if (!name) return null;
    return this.components.get(name) || null;
  }

  /** 在指定文件里找 handler 声明行；找不到返回文件第 1 行 */
  async resolveHandler(file: string | null | undefined, handler: string | null | undefined): Promise<SourceLocation | null> {
    if (!file) return null;
    const abs = path.resolve(file);
    let text: string;
    try {
      text = await this.readText(abs);
    } catch {
      return null;
    }
    const { script, offset } = extractScript(text);
    if (!handler) return null;
    const name = handler.replace(/[^\w$]/g, '');
    if (!name) return null;

    const patterns = [
      new RegExp(`function\\s+${escapeRegExp(name)}\\s*\\(`),
      new RegExp(`(?:const|let|var)\\s+${escapeRegExp(name)}\\s*=`),
      new RegExp(`\\b${escapeRegExp(name)}\\s*\\([^)]*\\)\\s*\\{`),
      new RegExp(`\\b${escapeRegExp(name)}\\s*:`)
    ];
    const starts = lineStarts(text);
    for (const re of patterns) {
      const m = re.exec(script);
      if (m) {
        const startLine = lineAt(starts, offset + m.index);
        const brace = text.indexOf('{', offset + m.index);
        const endLine = brace >= 0 && brace - (offset + m.index) < 400
          ? blockEndLine(text, starts, brace)
          : startLine;
        return { file: abs, line: startLine, endLine, kind: 'method' };
      }
    }
    return null;
  }

  /** 找不到 handler 时的兜底：定位 SFC 里的第一个 emit(...) */
  async resolveEmit(file: string | null | undefined, label?: string | null): Promise<SourceLocation | null> {
    if (!file) return null;
    const abs = path.resolve(file);
    let text: string;
    try {
      text = await this.readText(abs);
    } catch {
      return null;
    }
    const { script, offset } = extractScript(text);
    let m: RegExpExecArray | null = null;
    if (label) {
      m = new RegExp(`emit\\s*\\(\\s*['"]${escapeRegExp(label)}['"]`).exec(script);
    }
    if (!m) m = /emit\s*\(\s*['"][^'"]+['"]/.exec(script);
    if (!m) return null;
    return { file: abs, line: lineAt(lineStarts(text), offset + m.index), kind: 'method' };
  }

  private async readText(file: string): Promise<string> {
    const cached = this.textCache.get(file);
    if (cached) return cached.text;
    const text = await fsp.readFile(file, 'utf8');
    const entry = { text, lines: text.split(/\r?\n/) };
    if (this.textCache.size > 2000) this.textCache.clear();
    this.textCache.set(file, entry);
    return text;
  }

  private async collectFiles(dir: string, root: string, out: IndexFile[], depth: number): Promise<void> {
    if (out.length >= MAX_FILES || depth > 20) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue;
        await this.collectFiles(full, root, out, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!SOURCE_EXT.has(ext)) continue;
      try {
        const stat = await fsp.stat(full);
        if (stat.size > MAX_FILE_BYTES) continue;
      } catch {
        continue;
      }
      out.push({ file: full, root });
    }
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export { maskJava };
