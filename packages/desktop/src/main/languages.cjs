'use strict';

/**
 * 项目语言成分扫描：选中项目后自动判断里面有哪些语言、入口在哪、能不能一键接入。
 * 只做只读扫描，不改用户项目。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const IGNORE_DIRS = new Set([
  '.git', '.svn', '.hg', '.idea', '.vscode', 'node_modules', 'target', 'dist',
  'build', 'out', 'coverage', 'logs', 'log', '.gradle', '.next', '.nuxt',
  'vendor', 'bin', 'obj', 'release', '__pycache__', '.venv', 'venv', 'env',
  '.tox', '.mypy_cache', '.pytest_cache', '.cache', '.cargo', '.rustup',
  'pods', 'deriveddata', '.dart_tool'
]);

const MANIFEST_NAMES = new Set([
  'package.json', 'go.mod', 'cargo.toml', 'cmakelists.txt', 'makefile',
  'requirements.txt', 'pyproject.toml', 'pom.xml', 'build.gradle',
  'build.gradle.kts', 'meson.build'
]);

const NODE_SERVER_DEPS = [
  'express', 'koa', 'fastify', '@nestjs/core', '@nestjs/common', 'hono',
  'egg', 'socket.io', '@hapi/hapi', 'restify', 'polka', 'micro'
];

const PY_WEB_DEPS = ['fastapi', 'flask', 'django', 'tornado', 'aiohttp', 'starlette', 'sanic'];

async function exists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

async function readText(file, limit = 200000) {
  try {
    const stat = await fsp.stat(file);
    if (stat.size > 4 * 1024 * 1024) return '';
    const buf = await fsp.readFile(file);
    return buf.subarray(0, limit).toString('utf8');
  } catch {
    return '';
  }
}

async function readJson(file) {
  const text = await readText(file);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function walkProject(root, maxFiles = 20000) {
  const stats = {
    files: 0,
    truncated: false,
    byExt: new Map(),
    samples: new Map(),
    manifests: new Map(),
    nestedManifests: []
  };
  const queue = [root];
  while (queue.length && stats.files < maxFiles) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === '.svn') continue;
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name.toLowerCase())) continue;
        queue.push(path.join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const full = path.join(dir, entry.name);
      const lower = entry.name.toLowerCase();
      if (MANIFEST_NAMES.has(lower)) {
        if (dir === root) stats.manifests.set(lower, full);
        if (stats.nestedManifests.length < 60) stats.nestedManifests.push(full);
      }
      const ext = path.extname(lower);
      if (!ext) continue;
      stats.files += 1;
      stats.byExt.set(ext, (stats.byExt.get(ext) || 0) + 1);
      const bucket = stats.samples.get(ext) || [];
      if (bucket.length < 600) bucket.push(full);
      stats.samples.set(ext, bucket);
      if (stats.files >= maxFiles) {
        stats.truncated = true;
        break;
      }
    }
  }
  return stats;
}

function countExt(stats, ...exts) {
  let total = 0;
  for (const ext of exts) total += stats.byExt.get(ext) || 0;
  return total;
}

function pickPackageManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(root, 'bun.lockb')) || fs.existsSync(path.join(root, 'bun.lock'))) return 'bun';
  return 'npm';
}

async function detectNode(root, stats, frontend) {
  const pkgPath = stats.manifests.get('package.json')
    || stats.nestedManifests.find((p) => p.split(path.sep).length - root.split(path.sep).length <= 3);
  if (!pkgPath) return null;
  const pkgFile = pkgPath;
  if (!(await exists(pkgFile))) return null;
  const pkg = (await readJson(pkgFile)) || {};
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const serverDeps = NODE_SERVER_DEPS.filter((name) => deps[name]);
  const scripts = pkg.scripts || {};
  const cwd = path.dirname(pkgFile);
  const hasVite = Boolean(deps.vite);
  const isFrontend = frontend && path.resolve(frontend.root) === path.resolve(cwd);
  const script = scripts.start ? 'start'
    : serverDeps.length && scripts.dev ? 'dev'
      : serverDeps.length && scripts.serve ? 'serve'
        : '';
  const files = countExt(stats, '.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx');
  const role = serverDeps.length ? '服务端' : (isFrontend || hasVite ? '前端' : '脚本 / 库');
  const canRun = Boolean(script) && !(isFrontend && !serverDeps.length);
  return {
    id: 'node',
    label: 'Node.js',
    files,
    role,
    auto: canRun,
    entry: script ? {
      kind: 'node',
      cwd,
      script,
      packageManager: pickPackageManager(cwd),
      label: `${pickPackageManager(cwd)} run ${script}`
    } : null,
    evidence: [
      pkgFile,
      ...serverDeps.slice(0, 3).map((name) => `依赖 ${name}`)
    ],
    reason: canRun
      ? (serverDeps.length ? `检测到 ${serverDeps.slice(0, 2).join(' / ')}` : `package.json 有 ${script} 脚本`)
      : (isFrontend ? '前端由浏览器探针接管' : '未找到可运行的服务端脚本')
  };
}

async function detectPython(root, stats) {
  const files = countExt(stats, '.py');
  if (!files) return null;
  const candidates = [];
  for (const name of ['main.py', 'app.py', 'run.py', 'server.py', 'manage.py', 'asgi.py', 'wsgi.py']) {
    const file = path.join(root, name);
    if (await exists(file)) candidates.push(file);
  }
  const requirements = [
    stats.manifests.get('requirements.txt'),
    stats.manifests.get('pyproject.toml')
  ].filter(Boolean);
  let framework = '';
  for (const file of requirements) {
    const text = (await readText(file)).toLowerCase();
    for (const name of PY_WEB_DEPS) {
      if (text.includes(name)) {
        framework = name;
        break;
      }
    }
    if (framework) break;
  }
  const entry = candidates[0] || '';
  return {
    id: 'python',
    label: 'Python',
    files,
    role: framework ? '服务端' : '脚本 / 服务',
    auto: Boolean(entry),
    entry: entry ? { kind: 'python', cwd: root, file: entry, label: `python ${path.basename(entry)}` } : null,
    evidence: [entry, ...(framework ? [`依赖 ${framework}`] : [])].filter(Boolean),
    reason: entry ? (framework ? `检测到 ${framework}` : '找到入口文件') : '未找到 main.py / app.py 等入口'
  };
}

async function detectGo(root, stats) {
  const files = countExt(stats, '.go');
  const mod = stats.manifests.get('go.mod');
  if (!files && !mod) return null;
  const mains = [];
  for (const file of (stats.samples.get('.go') || []).slice(0, 400)) {
    const text = await readText(file, 60000);
    if (/^package\s+main\b/m.test(text) && /^func\s+main\s*\(/m.test(text)) {
      mains.push(file);
    }
  }
  mains.sort((a, b) => {
    const da = a.split(path.sep).length;
    const db = b.split(path.sep).length;
    if (da !== db) return da - db;
    if (path.basename(a) === 'main.go') return -1;
    if (path.basename(b) === 'main.go') return 1;
    return a.localeCompare(b);
  });
  const entry = mains[0] || '';
  const pkgDir = entry ? path.dirname(entry) : '';
  return {
    id: 'go',
    label: 'Go',
    files,
    role: entry ? '服务端 / 命令' : '库',
    auto: Boolean(entry && mod),
    entry: entry && mod ? {
      kind: 'go',
      cwd: root,
      packageDir: pkgDir,
      rel: path.relative(root, pkgDir).replace(/\\/g, '/') || '.',
      label: `go run ${path.relative(root, pkgDir) || '.'}`
    } : null,
    evidence: [mod, entry].filter(Boolean),
    reason: entry ? '找到 package main' : '只找到库代码，没有 main 包'
  };
}

function stripTomlComments(text) {
  return text.replace(/#.*$/gm, '');
}

async function detectRust(root, stats) {
  const files = countExt(stats, '.rs');
  const manifest = stats.manifests.get('cargo.toml');
  if (!files && !manifest) return null;
  if (!manifest) {
    return { id: 'rust', label: 'Rust', files, role: '库', auto: false, entry: null, evidence: [], reason: '没有 Cargo.toml' };
  }
  const text = stripTomlComments(await readText(manifest));
  const hasPackage = /^\s*\[package\]/m.test(text);
  const isWorkspace = /^\s*\[workspace\]/m.test(text) && !hasPackage;
  const main = path.join(root, 'src', 'main.rs');
  const hasMain = await exists(main);
  const bins = [...text.matchAll(/^\s*\[\[bin\]\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
  const canRun = hasPackage && (hasMain || bins.length > 0);
  return {
    id: 'rust',
    label: 'Rust',
    files,
    role: canRun ? '服务端 / 命令' : (isWorkspace ? '工作区' : '库'),
    auto: canRun,
    entry: canRun ? { kind: 'rust', cwd: root, manifest, label: 'cargo run' } : null,
    evidence: [manifest, hasMain ? main : ''].filter(Boolean),
    reason: canRun
      ? (hasMain ? '找到 src/main.rs' : `找到 bin：${bins.join(' / ')}`)
      : (isWorkspace ? 'workspace 根目录，需要指定子 crate' : '没有可运行的 bin')
  };
}

async function detectNative(root, stats) {
  const cFiles = countExt(stats, '.c');
  const cppFiles = countExt(stats, '.cpp', '.cc', '.cxx');
  if (!cFiles && !cppFiles) return null;
  const build = [];
  if (stats.manifests.get('cmakelists.txt')) build.push('CMake');
  if (stats.manifests.get('makefile')) build.push('Make');
  if (stats.manifests.get('meson.build')) build.push('Meson');
  let mainFile = '';
  for (const file of [...(stats.samples.get('.c') || []), ...(stats.samples.get('.cpp') || []), ...(stats.samples.get('.cc') || [])].slice(0, 400)) {
    const text = await readText(file, 120000);
    if (/\b(int|void)\s+(w?main)\s*\(/.test(text)) {
      mainFile = file;
      break;
    }
  }
  const mixed = cFiles > 0 && cppFiles > 0;
  const canRun = Boolean(mainFile) && !mixed && build.length === 0;
  return {
    id: cppFiles > cFiles ? 'cpp' : 'c',
    label: cppFiles > cFiles ? 'C++' : 'C',
    files: cFiles + cppFiles,
    role: mainFile ? '服务端 / 命令' : '库',
    auto: canRun,
    entry: canRun ? { kind: 'native', cwd: root, mainFile, compiler: cppFiles ? 'g++' : 'gcc', label: `${cppFiles ? 'g++' : 'gcc'} ${path.basename(mainFile)}` } : null,
    evidence: [mainFile, ...build].filter(Boolean),
    reason: canRun
      ? '单入口、无构建系统，可直接编译'
      : (build.length ? `检测到 ${build.join(' / ')}，自动编译暂不接管` : (mixed ? 'C 与 C++ 混编，暂不自动编译' : '未找到 main 函数'))
  };
}

async function detectJava(root, stats, backend) {
  const files = countExt(stats, '.java', '.kt');
  if (!files && !stats.manifests.get('pom.xml') && !stats.manifests.get('build.gradle') && !stats.manifests.get('build.gradle.kts')) return null;
  return {
    id: 'java',
    label: 'Java',
    files,
    role: '服务端',
    auto: Boolean(backend),
    entry: backend ? { kind: 'java', label: `Agent 附加（${backend.build}）` } : null,
    evidence: [backend && backend.jar].filter(Boolean),
    reason: backend ? '已识别 Java 后端，自动附加 Agent' : '未识别到可附加的后端 JVM'
  };
}

async function scan(root, context = {}) {
  const stats = await walkProject(root);
  const frontend = context.frontend || null;
  const backend = context.backend || null;
  const languages = [];
  const checks = await Promise.all([
    detectNode(root, stats, frontend),
    detectPython(root, stats),
    detectGo(root, stats),
    detectRust(root, stats),
    detectNative(root, stats),
    detectJava(root, stats, backend)
  ]);
  for (const item of checks) {
    if (item && (item.files > 0 || item.auto)) languages.push(item);
  }
  const order = { java: 0, node: 1, python: 2, go: 3, rust: 4, c: 5, cpp: 5 };
  languages.sort((a, b) => (order[a.id] ?? 9) - (order[b.id] ?? 9));
  return {
    scannedAt: new Date().toISOString(),
    totalFiles: stats.files,
    truncated: stats.truncated,
    frontend,
    backend,
    languages
  };
}

module.exports = { scan };
