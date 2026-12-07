'use strict';

/**
 * 语言探针自动启动器：为每种语言准备一份「带探针的副本」并运行，不修改用户源码。
 * Node / Python 直接注入；Go 复制源码插桩；Rust 复制 crate 注属性；C 复制源码插宏。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const COPY_SKIP = new Set([
  '.git', '.svn', '.hg', '.idea', '.vscode', 'node_modules', 'target', 'dist',
  'build', 'out', 'coverage', 'logs', '.gradle', '.next', '.nuxt', 'vendor',
  '__pycache__', '.venv', 'venv', 'env', '.tox', '.mypy_cache', '.pytest_cache'
]);

function hashOf(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 10);
}

async function exists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

async function readText(file) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch {
    return '';
  }
}

function which(name, extraDirs = []) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = [
    ...extraDirs,
    ...String(process.env.PATH || '').split(path.delimiter)
  ].filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {
        /* next */
      }
    }
  }
  return '';
}

function findGo() {
  if (process.env.GOROOT) {
    const candidate = path.join(process.env.GOROOT, 'bin', process.platform === 'win32' ? 'go.exe' : 'go');
    if (fs.existsSync(candidate)) return candidate;
  }
  return which('go', ['D:\\toolchains\\go\\bin']);
}

function findCargo() {
  if (process.env.CARGO_HOME) {
    const candidate = path.join(process.env.CARGO_HOME, 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
    if (fs.existsSync(candidate)) return candidate;
  }
  return which('cargo', ['D:\\toolchains\\cargo\\bin']);
}

function findGcc(kind) {
  const names = kind === 'cpp' ? ['g++', 'clang++'] : ['gcc', 'cc', 'clang'];
  for (const name of names) {
    const hit = which(name, ['D:\\toolchains\\mingw64\\mingw64\\bin', 'D:\\toolchains\\mingw64\\bin']);
    if (hit) return hit;
  }
  return '';
}

function findPython() {
  if (process.env.XUNJI_PYTHON && fs.existsSync(process.env.XUNJI_PYTHON)) return process.env.XUNJI_PYTHON;
  const direct = which('python', []);
  if (direct) return direct;
  return which('py', []);
}

async function copyTree(src, dest, filter) {
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (filter && !filter(from, entry)) continue;
    if (entry.isDirectory()) {
      if (COPY_SKIP.has(entry.name.toLowerCase())) continue;
      await copyTree(from, to, filter);
    } else if (entry.isFile()) {
      await fsp.copyFile(from, to);
    }
  }
}

function streamChild(child, prefix, log, onClose) {
  let buffer = '';
  const push = (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const raw of lines) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
      if (line.trim()) log(`[${prefix}] ${line}`);
    }
  };
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  child.on('close', (code) => {
    if (buffer.trim()) log(`[${prefix}] ${buffer.trim()}`);
    onClose(code);
  });
}

function runOnce(command, args, options = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      windowsHide: true,
      shell: Boolean(options.shell),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('error', (error) => resolve({ code: -1, out, err: String(error) }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function taskkillPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const file = path.join(root, 'System32', 'taskkill.exe');
  return fs.existsSync(file) ? file : 'taskkill';
}

async function killTree(child) {
  if (!child || child.killed || !child.pid) return;
  if (process.platform === 'win32') {
    const code = await new Promise((resolve) => {
      const killer = spawn(taskkillPath(), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      killer.on('close', resolve);
      killer.on('error', () => resolve(-1));
    });
    if (code !== 0) {
      try { process.kill(child.pid); } catch { /* ignore */ }
    }
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
}

/* ---------------- Node ---------------- */

async function startNode(plan, ctx) {
  const register = path.join(ctx.paths.nodeProbe || '', 'register.cjs');
  if (!(await exists(register))) throw new Error(`找不到 Node 探针：${register}`);
  const registerArg = register.replace(/\\/g, '/');
  const env = {
    ...process.env,
    XUNJI_DAEMON: ctx.daemonUrl,
    XUNJI_NODE_ROOTS: plan.entry.cwd || ctx.root,
    XUNJI_NODE_ENTRY: ctx.entryHint || '',
    XUNJI_NODE_NAME: 'node-auto',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require "${registerArg}"`.trim()
  };
  const command = plan.entry.packageManager || 'npm';
  const args = ['run', plan.entry.script];
  ctx.log(`[node] ${command} ${args.join(' ')}（cwd=${plan.entry.cwd}）`);
  const child = spawn(command, args, {
    cwd: plan.entry.cwd,
    env,
    windowsHide: true,
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  streamChild(child, 'node', ctx.log, (code) => ctx.onClose(code));
  return child;
}

/* ---------------- Python ---------------- */

async function startPython(plan, ctx) {
  const probeDir = ctx.paths.pyProbe || '';
  if (!(await exists(path.join(probeDir, 'sitecustomize.py')))) {
    throw new Error(`找不到 Python 探针：${probeDir}`);
  }
  const python = findPython();
  if (!python) throw new Error('未找到 python 解释器');
  const version = await runOnce(python, ['-c', 'import sys;print("%d.%d" % sys.version_info[:2])'], { cwd: ctx.root });
  const ver = (version.out || '').trim();
  if (version.code !== 0 || !ver) throw new Error(`Python 不可用：${version.err || 'exit ' + version.code}`);
  const [major, minor] = ver.split('.').map(Number);
  if (major < 3 || (major === 3 && minor < 12)) {
    throw new Error(`Python ${ver} 不支持 sys.monitoring，需要 3.12+`);
  }
  const sep = process.platform === 'win32' ? ';' : ':';
  const env = {
    ...process.env,
    PYTHONPATH: `${probeDir}${process.env.PYTHONPATH ? sep + process.env.PYTHONPATH : ''}`,
    XUNJI_PY_ENABLE: '1',
    XUNJI_DAEMON: ctx.daemonUrl,
    XUNJI_PY_DAEMON: ctx.daemonUrl,
    XUNJI_PY_ROOTS: ctx.root,
    XUNJI_PY_ENTRY: ctx.entryHint || '',
    XUNJI_PY_NAME: 'python-auto'
  };
  const args = ['-u', plan.entry.file];
  if (path.basename(plan.entry.file) === 'manage.py') args.push('runserver', '--noreload');
  ctx.log(`[python] ${python} ${args.join(' ')}（Python ${ver}）`);
  const child = spawn(python, args, {
    cwd: plan.entry.cwd || ctx.root,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  streamChild(child, 'python', ctx.log, (code) => ctx.onClose(code));
  return child;
}

/* ---------------- Go ---------------- */

async function startGo(plan, ctx) {
  const probeDir = ctx.paths.goProbe || '';
  if (!(await exists(path.join(probeDir, 'go.mod')))) throw new Error(`找不到 Go 探针：${probeDir}`);
  const go = findGo();
  if (!go) throw new Error('未找到 go 命令');

  const tempRoot = path.join(os.tmpdir(), `xunji-go-${hashOf(ctx.root)}`);
  await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(tempRoot, { recursive: true });
  await copyTree(ctx.root, tempRoot, (from, entry) => entry.isFile() && entry.name.endsWith('.go'));
  for (const name of ['go.mod', 'go.sum']) {
    const file = path.join(ctx.root, name);
    if (await exists(file)) await fsp.copyFile(file, path.join(tempRoot, name));
  }
  if (!(await exists(path.join(tempRoot, 'go.mod')))) throw new Error('项目缺少 go.mod');

  let instrument = path.join(probeDir, 'xunji-instrument.exe');
  if (!(await exists(instrument))) {
    instrument = path.join(tempRoot, '.xunji-instrument.exe');
    ctx.log('[go] 首次使用，正在编译插桩工具…');
    const build = await runOnce(go, ['build', '-o', instrument, './cmd/xunji-instrument'], { cwd: probeDir });
    if (build.code !== 0) throw new Error(`插桩工具编译失败：${(build.err || build.out).slice(-600)}`);
  }
  const instrumentRun = await runOnce(instrument, ['-dir', tempRoot, '-probe', 'xunji-probe/xunji'], { cwd: tempRoot });
  if (instrumentRun.code !== 0) throw new Error(`插桩失败：${(instrumentRun.err || instrumentRun.out).slice(-600)}`);
  if (instrumentRun.out.trim()) ctx.log(`[go] ${instrumentRun.out.trim()}`);

  await runOnce(go, ['mod', 'edit', '-require=xunji-probe@v0.0.0', `-replace=xunji-probe=${probeDir}`], { cwd: tempRoot });
  const env = {
    ...process.env,
    XUNJI_DAEMON: ctx.daemonUrl,
    XUNJI_GO_ROOTS: tempRoot,
    XUNJI_GO_ENTRY: ctx.entryHint || '',
    XUNJI_GO_NAME: 'go-auto'
  };
  const args = ['run', plan.entry.rel || '.'];
  ctx.log(`[go] ${go} ${args.join(' ')}（插桩副本 ${tempRoot}）`);
  const child = spawn(go, args, {
    cwd: tempRoot,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  streamChild(child, 'go', ctx.log, (code) => ctx.onClose(code));
  return child;
}

/* ---------------- Rust ---------------- */

function addRustDependency(toml, probeDir) {
  const dep = `xunji-probe = { path = "${probeDir.replace(/\\/g, '/')}" }`;
  if (/^\s*xunji-probe\s*=/m.test(toml)) {
    return toml.replace(/^\s*xunji-probe\s*=.*$/m, dep);
  }
  if (/^\s*\[dependencies\]/m.test(toml)) {
    return toml.replace(/^(\s*\[dependencies\][^\n]*\n)/m, `$1${dep}\n`);
  }
  return `${toml.replace(/\s*$/, '')}\n\n[dependencies]\n${dep}\n`;
}

function instrumentRustSource(text) {
  const lines = text.split(/\r?\n/);
  let injected = 0;
  const out = [];
  let hasUse = /use\s+xunji_probe::trace\s*;/.test(text) || /use\s+xunji_probe::\{[^}]*trace/.test(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fnMatch = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+[A-Za-z_]\w*/.test(line);
    const isDecl = /;\s*$/.test(line) && !/\{/.test(line);
    if (fnMatch && !isDecl) {
      const prev = out.length ? out[out.length - 1] : '';
      if (!/#\[trace\]|#\[xunji_probe::trace\]/.test(prev)) {
        out.push('    #[trace]');
        injected += 1;
      }
    }
    out.push(line);
  }
  if (injected && !hasUse) {
    let insertAt = 0;
    while (insertAt < out.length && (/^\s*#!\[/.test(out[insertAt]) || /^\s*\/\//.test(out[insertAt]) || !out[insertAt].trim())) {
      insertAt += 1;
    }
    out.splice(insertAt, 0, 'use xunji_probe::trace;');
  }
  return { text: out.join('\n'), injected };
}

async function startRust(plan, ctx) {
  const probeRoot = ctx.paths.rustProbe || '';
  const probeCrate = path.join(probeRoot, 'xunji');
  if (!(await exists(path.join(probeCrate, 'Cargo.toml')))) throw new Error(`找不到 Rust 探针：${probeCrate}`);
  const cargo = findCargo();
  if (!cargo) throw new Error('未找到 cargo 命令');

  const tempRoot = path.join(os.tmpdir(), `xunji-rust-${hashOf(ctx.root)}`);
  await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  await copyTree(ctx.root, tempRoot);
  const manifest = path.join(tempRoot, 'Cargo.toml');
  const toml = await readText(manifest);
  if (!toml) throw new Error('Cargo.toml 读取失败');
  await fsp.writeFile(manifest, addRustDependency(toml, probeCrate), 'utf8');

  let files = 0;
  let injected = 0;
  const srcDir = path.join(tempRoot, 'src');
  async function patchDir(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'target') continue;
        await patchDir(full);
      } else if (entry.name.endsWith('.rs')) {
        const text = await readText(full);
        const result = instrumentRustSource(text);
        if (result.injected) {
          await fsp.writeFile(full, result.text, 'utf8');
          files += 1;
          injected += result.injected;
        }
      }
    }
  }
  await patchDir(srcDir);
  ctx.log(`[rust] 已生成插桩副本：${files} 个文件，${injected} 个函数`);

  const env = {
    ...process.env,
    XUNJI_DAEMON: ctx.daemonUrl,
    XUNJI_RUST_ENTRY: ctx.entryHint || '',
    XUNJI_RUST_NAME: 'rust-auto',
    CARGO_TARGET_DIR: path.join(os.tmpdir(), `xunji-rust-target-${hashOf(ctx.root)}`)
  };
  if (!env.CARGO_HOME && /[\\/]toolchains[\\/]cargo[\\/]bin[\\/]cargo/i.test(cargo)) {
    env.CARGO_HOME = path.dirname(path.dirname(cargo));
    const rustupHome = path.join(path.dirname(env.CARGO_HOME), 'rustup');
    if (!env.RUSTUP_HOME && fs.existsSync(rustupHome)) env.RUSTUP_HOME = rustupHome;
  }
  const args = ['run', '--manifest-path', manifest];
  ctx.log(`[rust] ${cargo} run（首次需要编译，可能较慢）`);
  const child = spawn(cargo, args, {
    cwd: tempRoot,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  streamChild(child, 'rust', ctx.log, (code) => ctx.onClose(code));
  return child;
}

/* ---------------- C / C++ ---------------- */

function maskC(text) {
  const chars = text.split('');
  const mask = chars.slice();
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === '/' && chars[i + 1] === '/') {
      while (i < chars.length && chars[i] !== '\n') { mask[i] = ' '; i += 1; }
    } else if (chars[i] === '/' && chars[i + 1] === '*') {
      mask[i] = ' '; mask[i + 1] = ' '; i += 2;
      while (i < chars.length && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') mask[i] = ' ';
        i += 1;
      }
      if (i < chars.length) { mask[i] = ' '; mask[i + 1] = ' '; i += 2; }
    } else if (chars[i] === '"' || chars[i] === "'") {
      const quote = chars[i];
      mask[i] = ' '; i += 1;
      while (i < chars.length) {
        if (chars[i] === '\\') { mask[i] = ' '; if (i + 1 < chars.length) mask[i + 1] = ' '; i += 2; continue; }
        if (chars[i] === quote) { mask[i] = ' '; i += 1; break; }
        if (chars[i] !== '\n') mask[i] = ' ';
        i += 1;
      }
    } else {
      i += 1;
    }
  }
  return mask.join('');
}

const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'do', 'else']);

function instrumentCSource(text) {
  text = text.replace(/#include\s+"(?:\.{1,2}[\\/])*xunji_probe\.h"/g, '#include "xunji_probe.h"');
  const masked = maskC(text);
  const inserts = [];
  let depth = 0;
  let i = 0;
  let count = 0;
  while (i < masked.length) {
    const ch = masked[i];
    if (ch === '{') {
      if (depth === 0) {
        const before = masked.slice(Math.max(0, i - 400), i);
        const cut = Math.max(before.lastIndexOf(';'), before.lastIndexOf('}'), before.lastIndexOf('#'));
        const header = before.slice(cut + 1);
        const sig = header.match(/([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?$/);
        if (sig && !CONTROL.has(sig[1]) && !header.includes('=')) {
          let d = 0;
          let j = i;
          for (; j < masked.length; j++) {
            if (masked[j] === '{') d += 1;
            else if (masked[j] === '}') {
              d -= 1;
              if (d === 0) break;
            }
          }
          if (j < masked.length) {
            const body = masked.slice(i + 1, j);
            if (/\bXUNJI_(BEGIN|TRACE)\s*\(/.test(body)) {
              i = j + 1;
              continue;
            }
            inserts.push({ at: i + 1, text: '\n    XUNJI_BEGIN();' });
            let bd = 0;
            for (let k = i + 1; k < j; k++) {
              const c = masked[k];
              if (c === '{') bd += 1;
              else if (c === '}') bd -= 1;
              else if (bd === 0
                && masked.slice(k, k + 6) === 'return'
                && !/[\w]/.test(masked[k - 1] || '')
                && !/[\w]/.test(masked[k + 6] || '')) {
                inserts.push({ at: k, text: 'XUNJI_END(); ' });
              }
            }
            inserts.push({ at: j, text: '\n    XUNJI_END();\n' });
            count += 1;
            i = j + 1;
            continue;
          }
        }
      }
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    i += 1;
  }
  if (!count) return { text, count };
  let out = text;
  for (const item of inserts.sort((a, b) => b.at - a.at)) {
    out = out.slice(0, item.at) + item.text + out.slice(item.at);
  }
  if (!/#include\s+"xunji_probe\.h"/.test(out)) {
    out = `#include "xunji_probe.h"\n${out}`;
  }
  return { text: out, count };
}

async function startNative(plan, ctx) {
  const probeDir = ctx.paths.nativeProbe || '';
  if (!(await exists(path.join(probeDir, 'xunji_probe.c')))) throw new Error(`找不到 C 探针：${probeDir}`);
  const compiler = findGcc(plan.id);
  if (!compiler) throw new Error(`未找到 ${plan.id === 'cpp' ? 'g++' : 'gcc'} 编译器`);

  const tempRoot = path.join(os.tmpdir(), `xunji-native-${hashOf(ctx.root)}`);
  await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  await copyTree(ctx.root, tempRoot, (from, entry) => entry.isFile() && /\.(c|cc|cpp|cxx|h|hpp|hh)$/i.test(entry.name));

  const sources = [];
  let functions = 0;
  async function patchDir(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (COPY_SKIP.has(entry.name.toLowerCase())) continue;
        await patchDir(full);
      } else if (/\.(c|cc|cpp|cxx)$/i.test(entry.name)) {
        const text = await readText(full);
        const result = instrumentCSource(text);
        if (result.count) {
          await fsp.writeFile(full, result.text, 'utf8');
          functions += result.count;
        }
        sources.push(full);
      }
    }
  }
  await patchDir(tempRoot);
  if (!sources.length) throw new Error('没有找到 C/C++ 源文件');
  ctx.log(`[${plan.id}] 已生成插桩副本：${sources.length} 个源文件，${functions} 个函数`);

  const output = path.join(tempRoot, process.platform === 'win32' ? 'app.exe' : 'app');
  const args = [
    ...sources,
    path.join(probeDir, 'xunji_probe.c'),
    '-I', tempRoot,
    '-I', probeDir,
    '-o', output
  ];
  if (process.platform === 'win32') args.push('-static', '-lws2_32');
  ctx.log(`[${plan.id}] ${compiler} 编译 ${sources.length} 个文件…`);
  const build = await runOnce(compiler, args, { cwd: tempRoot });
  if (build.code !== 0) throw new Error(`编译失败：${(build.err || build.out).slice(-800)}`);

  const env = {
    ...process.env,
    XUNJI_DAEMON: ctx.daemonUrl,
    XUNJI_NATIVE_ENTRY: ctx.entryHint || '',
    XUNJI_NATIVE_NAME: `${plan.id}-auto`
  };
  ctx.log(`[${plan.id}] 运行 ${output}`);
  const child = spawn(output, [], {
    cwd: tempRoot,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  streamChild(child, plan.id, ctx.log, (code) => ctx.onClose(code));
  return child;
}

/* ---------------- entry ---------------- */

const STARTERS = {
  node: startNode,
  python: startPython,
  go: startGo,
  rust: startRust,
  c: startNative,
  cpp: startNative
};

/**
 * 启动一个语言的探针进程。
 * @returns {Promise<{child: import('child_process').ChildProcess, stop: Function}>}
 */
async function start(plan, ctx) {
  const starter = STARTERS[plan.id];
  if (!starter) throw new Error(`暂不支持自动接入：${plan.label}`);
  if (!plan.auto) throw new Error(plan.reason || `${plan.label} 没有可自动运行的入口`);
  let child = null;
  let stopped = false;
  const handle = {
    get child() { return child; },
    get stopped() { return stopped; },
    async stop() {
      stopped = true;
      if (child) await killTree(child);
    }
  };
  const childCtx = {
    ...ctx,
    onClose: (code) => {
      if (stopped) return;
      ctx.onClose(code);
    }
  };
  child = await starter(plan, childCtx);
  if (stopped) await killTree(child);
  return handle;
}

module.exports = { start, findGo, findCargo, findGcc, findPython, instrumentCSource, instrumentRustSource };
