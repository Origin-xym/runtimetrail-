'use strict';

const {
  app,
  BrowserWindow,
  Menu,
  clipboard,
  dialog,
  ipcMain,
  safeStorage,
  shell
} = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const agentCli = require('./agents.cjs');

const APP_NAME = '循迹';
const APP_ID = 'Xunji';

app.setName(APP_ID);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 5000;
const MAX_TREE_DEPTH = 9;
const IGNORED_DIRS = new Set([
  '.git', '.svn', '.hg', '.idea', '.vscode', 'node_modules', 'target', 'dist',
  'build', 'out', 'coverage', 'logs', 'log', '.gradle', '.next', '.nuxt',
  'vendor', 'bin', 'obj', 'release', '__pycache__', '.venv', 'venv', 'env',
  '.tox', '.mypy_cache', '.pytest_cache', '.cache'
]);
const TEXT_EXT = new Set([
  '.java', '.kt', '.kts', '.xml', '.yml', '.yaml', '.properties', '.sql',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte', '.css',
  '.scss', '.less', '.html', '.htm', '.json', '.md', '.txt', '.py', '.go',
  '.rs', '.toml', '.ini', '.conf', '.sh', '.ps1', '.bat', '.cmd', '.gradle'
]);
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.zip',
  '.gz', '.7z', '.rar', '.jar', '.war', '.class', '.exe', '.dll', '.so',
  '.dylib', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.mov'
]);

let mainWindow = null;
let managedDaemon = null;
const aiControllers = new Map();
const agentStates = new Map();

function appRoot() {
  if (app.isPackaged) return process.resourcesPath;
  return path.resolve(__dirname, '../../../..');
}

function daemonCliPath() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'daemon', 'cli.js');
  return path.resolve(__dirname, '../../../daemon/dist/cli.js');
}

function runtimePaths() {
  const root = appRoot();
  const packaged = app.isPackaged;
  return {
    appRoot: root,
    daemonCli: daemonCliPath(),
    daemonPort: loadConfig().daemonPort,
    daemonUrl: loadConfig().daemonUrl,
    agentJar: packaged
      ? path.join(process.resourcesPath, 'agent-java', 'xunji-agent.jar')
      : path.join(root, 'packages', 'agent-java', 'target', 'xunji-agent.jar'),
    probeLauncher: packaged
      ? path.join(process.resourcesPath, 'probe-web', 'dev-with-probe.mjs')
      : path.join(root, 'packages', 'probe-web', 'dev-with-probe.mjs'),
    probeServer: packaged
      ? path.join(process.resourcesPath, 'probe-web', 'probe.js')
      : path.join(root, 'packages', 'probe-web', 'probe.js')
  };
}

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function defaultConfig() {
  return {
    version: 2,
    theme: 'dark',
    daemonPort: 9527,
    daemonUrl: 'http://127.0.0.1:9527',
    model: { baseUrl: '', model: '', apiKeyCipher: null },
    agents: [],
    activeAgentId: '',
    recentProjects: []
  };
}

function loadConfig() {
  const cfg = defaultConfig();
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      Object.assign(cfg, parsed);
      cfg.model = Object.assign(defaultConfig().model, parsed.model || {});
      cfg.agents = Array.isArray(parsed.agents)
        ? parsed.agents.map(agentCli.normalizeAgent).filter(Boolean)
        : [];
      cfg.activeAgentId = typeof parsed.activeAgentId === 'string' ? parsed.activeAgentId : '';
      if (cfg.activeAgentId && !cfg.agents.some((agent) => agent.id === cfg.activeAgentId)) {
        cfg.activeAgentId = '';
      }
      cfg.recentProjects = Array.isArray(parsed.recentProjects) ? parsed.recentProjects : [];
    }
  } catch {
    // 首次启动或配置损坏时使用默认值
  }
  cfg.version = 2;
  if (!cfg.daemonUrl) cfg.daemonUrl = `http://127.0.0.1:${cfg.daemonPort || 9527}`;
  return cfg;
}

function writeConfig(cfg) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), 'utf8');
}

function publicAgent(agent) {
  const meta = agentCli.typeMeta(agent.type) || {};
  const runtime = agentStates.get(agent.id) || { status: 'unknown' };
  return {
    ...agent,
    typeLabel: meta.label || agent.type,
    accountHint: meta.accountHint || '',
    quotaUrl: meta.quotaUrl || '',
    description: meta.description || '',
    runtime
  };
}

function publicConfig() {
  const cfg = loadConfig();
  const agents = (cfg.agents || []).map(publicAgent);
  const activeAgent = agents.find((agent) => agent.id === cfg.activeAgentId) || null;
  return {
    theme: cfg.theme,
    daemonPort: cfg.daemonPort,
    daemonUrl: cfg.daemonUrl,
    model: {
      baseUrl: cfg.model.baseUrl || '',
      model: cfg.model.model || '',
      hasKey: Boolean(cfg.model.apiKeyCipher)
    },
    agents,
    activeAgentId: activeAgent ? activeAgent.id : '',
    activeAgent,
    agentTypes: Object.entries(agentCli.AGENT_TYPES).map(([type, meta]) => ({
      type,
      label: meta.label,
      command: meta.command,
      description: meta.description,
      accountHint: meta.accountHint,
      quotaUrl: meta.quotaUrl
    })),
    recentProjects: cfg.recentProjects,
    appVersion: app.getVersion(),
    platform: process.platform,
    userData: app.getPath('userData')
  };
}

function encryptSecret(value) {
  if (!value) return null;
  if (safeStorage.isEncryptionAvailable()) {
    return `v1:${safeStorage.encryptString(value).toString('base64')}`;
  }
  return `plain:${Buffer.from(value, 'utf8').toString('base64')}`;
}

function decryptSecret(cipher) {
  if (!cipher || typeof cipher !== 'string') return '';
  const [kind, data] = cipher.split(':', 2);
  try {
    if (kind === 'v1') return safeStorage.decryptString(Buffer.from(data, 'base64'));
    if (kind === 'plain') return Buffer.from(data, 'base64').toString('utf8');
  } catch {
    return '';
  }
  return '';
}

function normalizeDaemonUrl(value) {
  let url = String(value || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) url = `http://${url || '127.0.0.1:9527'}`;
  return url;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeResolve(root, file) {
  const rootAbs = path.resolve(root);
  const target = path.isAbsolute(file) ? path.resolve(file) : path.resolve(rootAbs, file);
  if (!isInside(rootAbs, target)) throw new Error('文件不在当前项目目录内');
  return target;
}

async function exists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function readText(file) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch {
    return '';
  }
}

function nameFromRoot(root) {
  return path.basename(root) || root;
}

async function walkFiles(root, visitor, depth = 0, state = { count: 0 }) {
  if (depth > MAX_TREE_DEPTH || state.count > MAX_TREE_ENTRIES) return;
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  for (const entry of entries) {
    if (state.count > MAX_TREE_ENTRIES) return;
    if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
    if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    state.count += 1;
    if (entry.isDirectory()) {
      await walkFiles(full, visitor, depth + 1, state);
    } else if (entry.isFile()) {
      await visitor(full);
    }
  }
}

async function findFiles(root, predicate, limit = 20) {
  const found = [];
  await walkFiles(root, async (file) => {
    if (found.length >= limit) return;
    if (predicate(file)) found.push(file);
  });
  return found;
}

function packageHasVite(pkg) {
  if (!pkg) return false;
  const deps = Object.assign({}, pkg.dependencies || {}, pkg.devDependencies || {});
  return Boolean(deps.vite) || /\bvite\b/.test(String((pkg.scripts || {}).dev || ''));
}

async function frontendAt(root, dir) {
  const pkg = await readJson(path.join(dir, 'package.json'));
  if (!pkg || !packageHasVite(pkg)) return null;
  const rel = path.relative(root, dir).replace(/\\/g, '/') || '.';
  return { root: dir, rel, name: pkg.name || path.basename(dir) };
}

async function detectFrontend(root) {
  const direct = await frontendAt(root, root);
  if (direct) return direct;
  const preferred = [
    'frontend', 'web', 'client', 'ui',
    'apps/web', 'apps/frontend', 'packages/web', 'packages/frontend'
  ];
  for (const rel of preferred) {
    const found = await frontendAt(root, path.join(root, rel));
    if (found) return found;
  }
  let entries = [];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (/^(node_modules|\.git|target|dist|build|backup|doc|docs)$/i.test(entry.name)) continue;
    const found = await frontendAt(root, path.join(root, entry.name));
    if (found) return found;
  }
  return null;
}

async function findBackendJar(dir) {
  const target = path.join(dir, 'target');
  let names = [];
  try {
    names = await fsp.readdir(target);
  } catch {
    return null;
  }
  const jars = [];
  for (const name of names) {
    if (!/\.jar$/i.test(name) || /(sources|javadoc|tests)\.jar$/i.test(name)) continue;
    const full = path.join(target, name);
    try {
      const stat = await fsp.stat(full);
      jars.push({ full, mtime: stat.mtimeMs, size: stat.size });
    } catch {
      /* ignore */
    }
  }
  jars.sort((a, b) => b.mtime - a.mtime || b.size - a.size);
  return jars[0] ? jars[0].full : null;
}

async function detectJavaScope(dir) {
  const pom = await readText(path.join(dir, 'pom.xml'));
  if (pom) {
    const head = pom.split('<dependencies>')[0];
    const groups = [...head.matchAll(/<groupId>\s*([^<]+?)\s*<\/groupId>/g)]
      .map((m) => m[1].trim())
      .filter((g) => /^[A-Za-z_][\w.]*$/.test(g) && !/^org\.springframework\.boot$/.test(g));
    if (groups.length) return groups[0];
  }

  const src = path.join(dir, 'src', 'main', 'java');
  const files = await findFiles(src, (file) => /\.java$/i.test(file), 50);
  const packages = new Set();
  for (const file of files) {
    const rel = path.relative(src, file).replace(/\\/g, '/');
    const parts = rel.split('/');
    parts.pop();
    if (parts.length) packages.add(parts.join('.'));
  }
  if (!packages.size) return null;
  const lists = [...packages].map((p) => p.split('.'));
  let prefix = lists[0];
  for (const parts of lists.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < parts.length && prefix[i] === parts[i]) i += 1;
    prefix = prefix.slice(0, i);
    if (!prefix.length) break;
  }
  return prefix.length ? prefix.join('.') : null;
}

async function backendAt(root, dir) {
  const maven = await exists(path.join(dir, 'pom.xml'));
  const gradle = (await exists(path.join(dir, 'build.gradle'))) || (await exists(path.join(dir, 'build.gradle.kts')));
  if (!maven && !gradle) return null;
  const jar = await findBackendJar(dir);
  const scope = await detectJavaScope(dir);
  if (!jar && !scope) return null;
  return {
    root: dir,
    rel: path.relative(root, dir).replace(/\\/g, '/') || '.',
    build: maven ? 'maven' : 'gradle',
    jar,
    scope
  };
}

async function detectBackend(root) {
  const preferred = [root, 'backend', 'server', 'api', 'service'];
  for (const rel of preferred) {
    const found = await backendAt(root, rel === root ? root : path.join(root, rel));
    if (found) return found;
  }
  let entries = [];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (/^(node_modules|\.git|target|dist|build|backup|doc|docs)$/i.test(entry.name)) continue;
    const found = await backendAt(root, path.join(root, entry.name));
    if (found) return found;
  }
  return null;
}

async function detectProject(root) {
  const tags = [];
  const entryPoints = [];
  const addEntry = (file, label, line = 1) => {
    if (!file || entryPoints.some((e) => e.path === file)) return;
    entryPoints.push({
      path: file,
      rel: path.relative(root, file).replace(/\\/g, '/'),
      label,
      line
    });
  };

  if (await exists(path.join(root, 'pom.xml'))) tags.push('Java', 'Maven');
  if (await exists(path.join(root, 'build.gradle'))) tags.push('Java', 'Gradle');
  if (await exists(path.join(root, 'build.gradle.kts'))) tags.push('Kotlin', 'Gradle');

  const pkg = await readJson(path.join(root, 'package.json'));
  if (pkg) {
    const deps = Object.assign({}, pkg.dependencies || {}, pkg.devDependencies || {});
    if (deps.vue) tags.push('Vue');
    if (deps.react || deps['react-dom']) tags.push('React');
    if (deps.next) tags.push('Next.js');
    if (deps.vite) tags.push('Vite');
    if (deps.typescript || deps['@types/node']) tags.push('TypeScript');
    if (!tags.includes('Vue') && !tags.includes('React')) tags.push('Node');
  }
  if (await exists(path.join(root, 'requirements.txt'))) tags.push('Python');
  if (await exists(path.join(root, 'pyproject.toml'))) tags.push('Python');
  if (await exists(path.join(root, 'go.mod'))) tags.push('Go');
  if (await exists(path.join(root, 'Cargo.toml'))) tags.push('Rust');

  const frontend = await detectFrontend(root);
  const backend = await detectBackend(root);
  if (frontend) {
    const frontendPkg = await readJson(path.join(frontend.root, 'package.json'));
    const deps = Object.assign({}, frontendPkg && frontendPkg.dependencies, frontendPkg && frontendPkg.devDependencies);
    if (deps.vue) tags.push('Vue');
    if (deps.react || deps['react-dom']) tags.push('React');
    if (deps.vite) tags.push('Vite');
    if (deps.typescript || deps['@types/node']) tags.push('TypeScript');
  }
  if (backend) {
    tags.push('Java');
    tags.push(backend.build === 'maven' ? 'Maven' : 'Gradle');
  }
  if (tags.length === 0) tags.push('通用项目');

  const controllers = await findFiles(root, (f) => /Controller\.java$/i.test(f), 12);
  for (const file of controllers) {
    addEntry(file, `${path.basename(file, '.java')} 控制器`);
  }
  const applications = await findFiles(root, (f) => /Application\.java$/i.test(f), 4);
  for (const file of applications) addEntry(file, `${path.basename(file, '.java')} 启动类`);

  const webEntries = [
    'src/main.ts', 'src/main.tsx', 'src/main.js', 'src/main.jsx',
    'src/App.vue', 'src/App.tsx', 'src/App.jsx',
    'src/router/index.ts', 'src/router/index.js'
  ];
  for (const rel of webEntries) {
    const file = path.join(root, rel);
    if (await exists(file)) addEntry(file, rel.includes('router') ? '前端路由' : '前端入口');
  }
  const pageFiles = await findFiles(root, (f) => /[\\/](pages|views)[\\/].*\.(vue|tsx|jsx)$/i.test(f), 8);
  for (const file of pageFiles) addEntry(file, '页面组件');

  for (const rel of ['main.py', 'app.py', 'manage.py']) {
    const file = path.join(root, rel);
    if (await exists(file)) addEntry(file, 'Python 入口');
  }
  for (const rel of ['main.go', 'src/main.rs']) {
    const file = path.join(root, rel);
    if (await exists(file)) addEntry(file, rel.endsWith('.go') ? 'Go 入口' : 'Rust 入口');
  }

  let fileCount = 0;
  await walkFiles(root, async () => { fileCount += 1; });
  return {
    name: nameFromRoot(root),
    root,
    stack: [...new Set(tags)],
    entryPoints: entryPoints.slice(0, 20),
    frontend,
    backend,
    fileCount
  };
}

async function openProject(input) {
  const root = path.resolve(String(input || ''));
  const stat = await fsp.stat(root);
  if (!stat.isDirectory()) throw new Error('请选择一个目录');
  const project = await detectProject(root);
  const cfg = loadConfig();
  const recent = cfg.recentProjects.filter((item) => path.resolve(item.root) !== root);
  recent.unshift({
    root,
    name: project.name,
    stack: project.stack,
    lastOpened: new Date().toISOString()
  });
  cfg.recentProjects = recent.slice(0, 12);
  writeConfig(cfg);
  return project;
}

async function listTree(root) {
  const rootAbs = path.resolve(String(root || ''));
  const state = { count: 0, truncated: false };
  const tree = [];

  async function walk(dir, rel, depth) {
    if (depth > MAX_TREE_DEPTH) return [];
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    const children = [];
    for (const entry of entries) {
      if (state.count >= MAX_TREE_ENTRIES) {
        state.truncated = true;
        break;
      }
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      state.count += 1;
      if (entry.isDirectory()) {
        const nested = await walk(full, childRel, depth + 1);
        children.push({ type: 'dir', name: entry.name, rel: childRel, path: full, children: nested });
      } else if (entry.isFile()) {
        children.push({
          type: 'file',
          name: entry.name,
          rel: childRel,
          path: full,
          ext: path.extname(entry.name).toLowerCase()
        });
      }
    }
    return children;
  }

  tree.push(...await walk(rootAbs, '', 0));
  return { root: rootAbs, tree, truncated: state.truncated, count: state.count };
}

async function readSource(root, file) {
  const target = safeResolve(root, file);
  const stat = await fsp.stat(target);
  if (!stat.isFile()) throw new Error('不是文件');
  if (stat.size > MAX_FILE_BYTES) throw new Error(`文件超过 ${(MAX_FILE_BYTES / 1024 / 1024).toFixed(0)} MB，已拒绝读取`);
  const ext = path.extname(target).toLowerCase();
  if (BINARY_EXT.has(ext)) throw new Error('二进制文件不支持预览');
  const buf = await fsp.readFile(target);
  if (buf.includes(0)) throw new Error('检测到二进制内容，已拒绝预览');
  return {
    path: target,
    rel: path.relative(path.resolve(root), target).replace(/\\/g, '/'),
    size: stat.size,
    ext,
    content: buf.toString('utf8')
  };
}

function spawnGitClone(url, parent) {
  return new Promise((resolve, reject) => {
    const repoName = String(url).replace(/[\\/]+$/, '').split(/[\\/:]/).pop().replace(/\.git$/i, '') || 'repo';
    const safeName = repoName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-');
    const dest = path.join(parent, safeName);
    if (fs.existsSync(dest)) {
      reject(new Error(`目标目录已存在：${dest}`));
      return;
    }
    const child = spawn('git', ['clone', '--depth', '1', url, dest], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    const push = (chunk) => {
      output += chunk.toString('utf8');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('clone:progress', output.slice(-4000));
      }
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => reject(new Error(err.code === 'ENOENT' ? '未找到 git，请先安装 Git 并加入 PATH' : String(err))));
    child.on('close', (code) => {
      if (code === 0) resolve(dest);
      else reject(new Error(`git clone 失败（exit ${code}）：\n${output.slice(-1200)}`));
    });
  });
}

async function fetchJson(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function daemonStatus(port) {
  const cfg = loadConfig();
  const p = Number(port) || cfg.daemonPort || 9527;
  const url = normalizeDaemonUrl(cfg.daemonUrl).replace(/:\d+$/, `:${p}`);
  try {
    const [health, status] = await Promise.all([
      fetchJson(`${url}/v1/health`, {}, 1500),
      fetchJson(`${url}/v1/status`, {}, 2500)
    ]);
    return {
      connected: true,
      managed: Boolean(managedDaemon && managedDaemon.port === p),
      url,
      port: p,
      health,
      status,
      logs: managedDaemon ? managedDaemon.logs.slice(-200) : []
    };
  } catch (err) {
    return {
      connected: false,
      managed: Boolean(managedDaemon && managedDaemon.port === p),
      url,
      port: p,
      error: String(err && err.message ? err.message : err),
      logs: managedDaemon ? managedDaemon.logs.slice(-200) : []
    };
  }
}

function appendDaemonLog(line) {
  if (!managedDaemon) return;
  const text = String(line || '').replace(/\r/g, '');
  for (const part of text.split('\n')) {
    if (!part.trim()) continue;
    managedDaemon.logs.push(part);
  }
  if (managedDaemon.logs.length > 1000) managedDaemon.logs.splice(0, managedDaemon.logs.length - 1000);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('daemon:log', managedDaemon.logs.slice(-200));
  }
}

async function setDaemonWorkspace(url, roots) {
  if (!Array.isArray(roots) || roots.length === 0) return null;
  return fetchJson(`${url}/v1/workspace`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roots })
  }, 30000);
}

async function startDaemon(port, workspace) {
  const cfg = loadConfig();
  const p = Number(port) || cfg.daemonPort || 9527;
  const url = `http://127.0.0.1:${p}`;
  const now = await daemonStatus(p);
  if (now.connected) {
    if (workspace) {
      try { await setDaemonWorkspace(url, [workspace]); } catch (err) { now.workspaceError = String(err); }
    }
    return now;
  }
  if (managedDaemon && managedDaemon.child && !managedDaemon.child.killed) {
    await stopDaemon();
  }
  const paths = runtimePaths();
  const cli = paths.daemonCli;
  if (!fs.existsSync(cli)) throw new Error(`找不到守护进程：${cli}\n请先执行 npm run build`);
  if (!fs.existsSync(paths.probeServer)) throw new Error(`找不到浏览器探针：${paths.probeServer}\n请检查安装包资源`);

  const args = [cli, '--port', String(p), '--probe', paths.probeServer];
  if (workspace) args.push('--workspace', workspace);
  const child = spawn(process.execPath, args, {
    cwd: appRoot(),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  managedDaemon = { child, port: p, workspace: workspace || '', logs: [], startedAt: Date.now() };
  child.stdout.on('data', (d) => appendDaemonLog(d.toString('utf8')));
  child.stderr.on('data', (d) => appendDaemonLog(d.toString('utf8')));
  child.on('exit', (code) => {
    appendDaemonLog(`[process exited ${code}]`);
    if (managedDaemon && managedDaemon.child === child) managedDaemon.child = null;
  });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 350));
    const status = await daemonStatus(p);
    if (status.connected) {
      if (workspace) {
        try { await setDaemonWorkspace(url, [workspace]); } catch (err) { status.workspaceError = String(err); }
      }
      return status;
    }
    if (!managedDaemon || !managedDaemon.child) break;
  }
  const logs = managedDaemon ? managedDaemon.logs.slice(-30).join('\n') : '';
  await stopDaemon();
  throw new Error(`守护进程启动超时。\n${logs}`);
}

async function stopDaemon() {
  if (!managedDaemon || !managedDaemon.child) {
    managedDaemon = null;
    return { stopped: false };
  }
  const child = managedDaemon.child;
  const pid = child.pid;
  managedDaemon = null;
  if (process.platform === 'win32' && pid) {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      killer.on('close', resolve);
      killer.on('error', resolve);
    });
  } else {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  return { stopped: true };
}

function aiEndpoint(baseUrl) {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('请先填写模型 Base URL');
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

function aiHeaders(key) {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${key}`
  };
}

const SYSTEM_PROMPT = `你是「循迹」的代码导读导师，面向正在阅读自己用 AI 生成的代码、或刚拉下来的开源项目的开发者。
你的任务不是泛泛介绍，而是帮助用户建立可验证的代码心智模型。
规则：
1. 先回答用户真正问的问题，再补必要背景；不要写空泛的“这个项目很优秀”。
2. 引用代码位置时使用“相对路径:行号”格式，例如 src/main.ts:12；不确定行号就只写路径。
3. 区分“静态代码推断”和“运行轨迹证据”。没有运行轨迹时不要假装知道实际执行情况。
4. 遇到不确定的框架行为、生成代码或缺失文件，明确说不确定，并给出下一步验证方法。
5. 用中文回答；代码块保留原语言。
6. 输出尽量结构化，但不要为了结构而堆标题。`;

function sendAi(sender, payload) {
  if (!sender.isDestroyed()) sender.send('ai:event', payload);
}

function updateAgentState(id, patch) {
  if (!id) return null;
  const previous = agentStates.get(id) || { status: 'unknown' };
  const next = {
    ...previous,
    ...patch,
    checkedAt: new Date().toISOString()
  };
  agentStates.set(id, next);
  return next;
}

function resolveAgentCwd(input) {
  const value = String(input || '').trim();
  if (!value) return app.getPath('home');
  const target = path.resolve(value);
  try {
    if (fs.statSync(target).isDirectory()) return target;
  } catch {
    /* fall through */
  }
  throw new Error(`智能体工作目录不存在：${value}`);
}

async function streamAgentAi(sender, payload, agent, cfg) {
  const { requestId, messages, context } = payload;
  const controller = new AbortController();
  aiControllers.set(requestId, controller);
  let child = null;
  try {
    const cwd = resolveAgentCwd(payload.cwd);
    const prompt = agentCli.buildPrompt({
      system: SYSTEM_PROMPT,
      context,
      messages
    });
    sendAi(sender, {
      requestId,
      type: 'agent',
      agentId: agent.id,
      agentName: agent.name,
      model: agent.model || ''
    });
    const result = await agentCli.runAgent(agent, {
      prompt,
      cwd,
      timeoutMs: 180000,
      signal: controller.signal,
      onChunk: (delta) => sendAi(sender, { requestId, type: 'chunk', delta }),
      onProcess: (processRef) => { child = processRef; }
    });
    updateAgentState(agent.id, {
      status: 'ready',
      model: result.model || agent.model || '',
      usage: result.usage || null,
      sessionId: result.sessionId || '',
      lastError: ''
    });
    sendAi(sender, {
      requestId,
      type: 'done',
      text: result.text,
      model: result.model || '',
      usage: result.usage || null,
      agentId: agent.id,
      agentName: agent.name
    });
  } catch (err) {
    if (controller.signal.aborted || (err && err.aborted)) {
      updateAgentState(agent.id, { status: 'ready', lastError: '' });
      sendAi(sender, { requestId, type: 'aborted' });
    } else {
      const message = String(err && err.message ? err.message : err);
      updateAgentState(agent.id, { status: 'error', lastError: message });
      sendAi(sender, { requestId, type: 'error', error: message, agentId: agent.id, agentName: agent.name });
    }
  } finally {
    aiControllers.delete(requestId);
    if (child && !child.killed) {
      // 正常结束后进程通常已退出；若仍存活，避免留下后台 CLI。
      try { child.stdin.end(); } catch { /* ignore */ }
    }
  }
}

async function streamAi(sender, payload) {
  const { requestId, messages, context } = payload;
  const cfg = loadConfig();
  const selectedId = payload.agentId || cfg.activeAgentId;
  const agent = selectedId ? cfg.agents.find((item) => item.id === selectedId) : null;
  if (agent) return streamAgentAi(sender, payload, agent, cfg);

  const controller = new AbortController();
  aiControllers.set(requestId, controller);
  const key = decryptSecret(cfg.model.apiKeyCipher);
  try {
    if (!cfg.model.baseUrl || !cfg.model.model) throw new Error('尚未配置模型或智能体，请到设置页配置');
    if (!key) throw new Error('尚未配置 API Key，请到设置页填写');
    const endpoint = aiEndpoint(cfg.model.baseUrl);
    const system = `${SYSTEM_PROMPT}\n\n${context ? `【当前上下文】\n${context}` : ''}`;
    const body = {
      model: cfg.model.model,
      messages: [{ role: 'system', content: system }, ...(Array.isArray(messages) ? messages : [])],
      temperature: 0.2,
      stream: true
    };
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: aiHeaders(key),
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`模型请求失败（HTTP ${res.status}）：${text.slice(0, 500)}`);
    }
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream') || !res.body) {
      const data = await res.json();
      const text = data && data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : JSON.stringify(data);
      sendAi(sender, { requestId, type: 'chunk', delta: text || '' });
      sendAi(sender, { requestId, type: 'done', text: text || '' });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let full = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const rawLine = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (!rawLine.startsWith('data:')) continue;
        const dataLine = rawLine.slice(5).trim();
        if (!dataLine || dataLine === '[DONE]') continue;
        try {
          const event = JSON.parse(dataLine);
          const delta = event.choices && event.choices[0] && event.choices[0].delta
            ? event.choices[0].delta.content
            : '';
          if (delta) {
            full += delta;
            sendAi(sender, { requestId, type: 'chunk', delta });
          }
        } catch {
          // 忽略非 JSON 心跳
        }
      }
    }
    sendAi(sender, { requestId, type: 'done', text: full });
  } catch (err) {
    if (controller.signal.aborted) sendAi(sender, { requestId, type: 'aborted' });
    else sendAi(sender, { requestId, type: 'error', error: String(err && err.message ? err.message : err) });
  } finally {
    aiControllers.delete(requestId);
  }
}

async function testModel(payload) {
  const cfg = loadConfig();
  const baseUrl = payload && payload.baseUrl ? payload.baseUrl : cfg.model.baseUrl;
  const model = payload && payload.model ? payload.model : cfg.model.model;
  const key = payload && payload.apiKey ? payload.apiKey : decryptSecret(cfg.model.apiKeyCipher);
  if (!baseUrl || !model) throw new Error('请先填写 Base URL 和模型名');
  const endpoint = aiEndpoint(baseUrl);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: aiHeaders(key || ''),
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: '只回复 OK' }],
      max_tokens: 8,
      stream: false
    })
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
  let content = '';
  try {
    const data = JSON.parse(text);
    content = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : '';
  } catch {
    content = text.slice(0, 200);
  }
  return { ok: true, reply: content || '连接成功' };
}

function registerIpc() {
  ipcMain.handle('config:get', () => publicConfig());
  ipcMain.handle('paths:get', () => runtimePaths());
  ipcMain.handle('config:save', (_event, patch) => {
    const cfg = loadConfig();
    if (!patch || typeof patch !== 'object') return publicConfig();
    if (typeof patch.theme === 'string') cfg.theme = patch.theme === 'light' ? 'light' : 'dark';
    if (patch.daemonPort != null) {
      const port = Number(patch.daemonPort);
      if (Number.isInteger(port) && port > 0 && port < 65536) cfg.daemonPort = port;
    }
    if (typeof patch.daemonUrl === 'string' && patch.daemonUrl.trim()) {
      cfg.daemonUrl = normalizeDaemonUrl(patch.daemonUrl);
    } else {
      cfg.daemonUrl = `http://127.0.0.1:${cfg.daemonPort}`;
    }
    if (patch.model && typeof patch.model === 'object') {
      if (typeof patch.model.baseUrl === 'string') cfg.model.baseUrl = patch.model.baseUrl.trim();
      if (typeof patch.model.model === 'string') cfg.model.model = patch.model.model.trim();
      if (patch.model.clearApiKey) cfg.model.apiKeyCipher = null;
      if (typeof patch.model.apiKey === 'string' && patch.model.apiKey.trim()) {
        cfg.model.apiKeyCipher = encryptSecret(patch.model.apiKey.trim());
      }
    }
    writeConfig(cfg);
    return publicConfig();
  });

  ipcMain.handle('agents:detect', () => agentCli.detectAgents());
  ipcMain.handle('agents:save', (_event, payload) => {
    const incoming = agentCli.normalizeAgent(payload);
    if (!incoming) throw new Error('请选择支持的智能体类型');
    if (!incoming.name) throw new Error('智能体名称不能为空');
    if (!incoming.command) throw new Error('智能体命令不能为空');
    const cfg = loadConfig();
    const existingIndex = cfg.agents.findIndex((agent) => agent.id === incoming.id);
    if (existingIndex >= 0) {
      const old = cfg.agents[existingIndex];
      cfg.agents[existingIndex] = {
        ...incoming,
        createdAt: old.createdAt || incoming.createdAt,
        updatedAt: new Date().toISOString()
      };
    } else {
      cfg.agents.push(incoming);
      if (!cfg.activeAgentId) cfg.activeAgentId = incoming.id;
    }
    writeConfig(cfg);
    return publicConfig();
  });
  ipcMain.handle('agents:delete', (_event, id) => {
    const target = String(id || '');
    const cfg = loadConfig();
    cfg.agents = cfg.agents.filter((agent) => agent.id !== target);
    if (cfg.activeAgentId === target) {
      cfg.activeAgentId = cfg.agents[0] ? cfg.agents[0].id : '';
    }
    agentStates.delete(target);
    writeConfig(cfg);
    return publicConfig();
  });
  ipcMain.handle('agents:activate', (_event, id) => {
    const target = String(id || '');
    const cfg = loadConfig();
    if (target && !cfg.agents.some((agent) => agent.id === target)) {
      throw new Error('智能体不存在');
    }
    cfg.activeAgentId = target;
    writeConfig(cfg);
    return publicConfig();
  });
  ipcMain.handle('agents:test', async (_event, id) => {
    const target = String(id || '');
    const cfg = loadConfig();
    const agent = cfg.agents.find((item) => item.id === target);
    if (!agent) throw new Error('智能体不存在');
    updateAgentState(agent.id, { status: 'testing', lastError: '' });
    try {
      const result = await agentCli.testAgent(agent, { cwd: app.getPath('home') });
      updateAgentState(agent.id, {
        status: 'ready',
        model: result.model || agent.model || '',
        usage: result.usage || null,
        sessionId: result.sessionId || '',
        lastError: ''
      });
      return { ok: true, result, config: publicConfig() };
    } catch (err) {
      const message = String(err && err.message ? err.message : err);
      updateAgentState(agent.id, { status: 'error', lastError: message });
      throw new Error(message);
    }
  });

  ipcMain.handle('project:pick', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择项目目录',
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return openProject(result.filePaths[0]);
  });

  ipcMain.handle('project:open', async (_event, root) => openProject(root));
  ipcMain.handle('project:recent', () => loadConfig().recentProjects);

  ipcMain.handle('project:clone', async (_event, payload) => {
    const url = String(payload && payload.url || '').trim();
    if (!url) throw new Error('请填写 Git 地址');
    if (!/^(https?:\/\/|git@|ssh:\/\/)/i.test(url)) throw new Error('只支持 http(s) 或 git@ 形式的 Git 地址');
    let parent = payload && payload.parent ? path.resolve(payload.parent) : '';
    if (!parent) {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择克隆到的父目录',
        properties: ['openDirectory', 'createDirectory']
      });
      if (result.canceled || !result.filePaths[0]) return null;
      parent = result.filePaths[0];
    }
    await fsp.mkdir(parent, { recursive: true });
    const dest = await spawnGitClone(url, parent);
    return openProject(dest);
  });

  ipcMain.handle('fs:tree', async (_event, root) => listTree(root));
  ipcMain.handle('fs:read', async (_event, payload) => readSource(payload.root, payload.file));
  ipcMain.handle('project:detect', async (_event, root) => detectProject(root));

  ipcMain.handle('daemon:status', async (_event, port) => daemonStatus(port));
  ipcMain.handle('daemon:start', async (_event, payload) => startDaemon(payload && payload.port, payload && payload.workspace));
  ipcMain.handle('daemon:stop', async () => stopDaemon());
  ipcMain.handle('daemon:logs', () => managedDaemon ? managedDaemon.logs.slice(-200) : []);
  ipcMain.handle('daemon:workspace', async (_event, payload) => {
    const cfg = loadConfig();
    return setDaemonWorkspace(normalizeDaemonUrl(payload && payload.url || cfg.daemonUrl), payload && payload.roots);
  });

  ipcMain.handle('daemon:export', async (_event, payload) => {
    const url = String(payload && payload.url || '').replace(/\/+$/, '');
    const traceId = encodeURIComponent(payload && payload.traceId || '');
    if (!url || !traceId) throw new Error('缺少轨迹 ID');
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出轨迹 JSONL',
      defaultPath: `xunji-${traceId}.jsonl`,
      filters: [{ name: 'JSONL', extensions: ['jsonl'] }]
    });
    if (result.canceled || !result.filePath) return { saved: false };
    const res = await fetch(`${url}/v1/traces/${traceId}/export`, { method: 'POST' });
    if (!res.ok) throw new Error(`导出失败（HTTP ${res.status}）`);
    await fsp.writeFile(result.filePath, Buffer.from(await res.arrayBuffer()));
    return { saved: true, path: result.filePath };
  });

  ipcMain.handle('ai:chat', (_event, payload) => {
    const requestId = payload && payload.requestId;
    if (!requestId) throw new Error('缺少 requestId');
    streamAi(mainWindow.webContents, payload).catch((err) => {
      sendAi(mainWindow.webContents, { requestId, type: 'error', error: String(err) });
    });
    return { ok: true, requestId };
  });
  ipcMain.on('ai:abort', (_event, requestId) => {
    const controller = aiControllers.get(requestId);
    if (controller) controller.abort();
  });
  ipcMain.handle('ai:test', (_event, payload) => testModel(payload));

  ipcMain.handle('shell:openExternal', async (_event, url) => {
    const value = String(url || '');
    if (!/^(https?:|vscode:|idea:)/i.test(value)) throw new Error('不支持的链接');
    await shell.openExternal(value);
    return true;
  });
  ipcMain.handle('shell:showItem', (_event, file) => {
    shell.showItemInFolder(String(file || ''));
    return true;
  });
  ipcMain.handle('shell:openPath', async (_event, target) => {
    const value = String(target || '');
    if (!value) throw new Error('缺少路径');
    const error = await shell.openPath(value);
    if (error) throw new Error(error);
    return true;
  });
  ipcMain.handle('clipboard:write', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#0d1117',
    title: APP_NAME,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  if (process.argv.includes('--devtools')) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (managedDaemon && managedDaemon.child && managedDaemon.child.pid) {
    try {
      spawn('taskkill', ['/PID', String(managedDaemon.child.pid), '/T', '/F'], { windowsHide: true });
    } catch { /* ignore */ }
  }
});
