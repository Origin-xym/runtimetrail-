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
const net = require('net');
const { spawn } = require('child_process');
const agentCli = require('./agents.cjs');
const languages = require('./languages.cjs');
const langRun = require('./lang-run.cjs');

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
let integration = null;
let integrationTimer = null;
let integrationFrontendChild = null;
let integrationBackendChild = null;
let backendPortValue = 8081;
let backendPortOpen = false;
let backendOpenPending = false;
let pendingFrontendOpen = null;
let integrationInstallChild = null;
let integrationStarting = false;
let integrationLangChildren = new Map();
let integrationGeneration = 0;
let attachJarCache = { source: '', target: '', mtimeMs: 0 };
let integrationScanning = false;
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
      : path.join(root, 'packages', 'probe-web', 'probe.js'),
    pyProbe: packaged
      ? path.join(process.resourcesPath, 'py-probe')
      : path.join(root, 'packages', 'py-probe'),
    nodeProbe: packaged
      ? path.join(process.resourcesPath, 'node-probe')
      : path.join(root, 'packages', 'node-probe'),
    goProbe: packaged
      ? path.join(process.resourcesPath, 'go-probe')
      : path.join(root, 'packages', 'go-probe'),
    rustProbe: packaged
      ? path.join(process.resourcesPath, 'rust-probe')
      : path.join(root, 'packages', 'rust-probe'),
    nativeProbe: packaged
      ? path.join(process.resourcesPath, 'native-probe')
      : path.join(root, 'packages', 'native-probe')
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
    autoIntegrate: true,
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
    autoIntegrate: cfg.autoIntegrate !== false,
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
      quotaUrl: meta.quotaUrl,
      installPackage: meta.install ? meta.install.package : '',
      installBin: meta.install ? meta.install.bin : '',
      installNote: meta.install ? meta.install.note : ''
    })),
    agentRuntimes: Object.keys(agentCli.AGENT_RUNTIMES).map((type) => {
      const meta = agentCli.runtimeMeta(type);
      return {
        type,
        label: meta.label,
        command: meta.command,
        description: meta.description,
        supported: meta.supported,
        homepage: meta.homepage,
        installPackage: meta.install ? meta.install.package : '',
        installBin: meta.install ? meta.install.bin : '',
        installNote: meta.install ? meta.install.note : ''
      };
    }),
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
  const languageScan = await languages.scan(root, { frontend, backend });
  return {
    name: nameFromRoot(root),
    root,
    stack: [...new Set(tags)],
    entryPoints: entryPoints.slice(0, 20),
    frontend,
    backend,
    languages: languageScan.languages,
    languageScan: {
      scannedAt: languageScan.scannedAt,
      totalFiles: languageScan.totalFiles,
      truncated: languageScan.truncated
    },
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
      const killer = spawn(taskkillPath(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      killer.on('close', resolve);
      killer.on('error', resolve);
    });
  } else {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  return { stopped: true };
}

function integrationSnapshot() {
  if (!integration) {
    return {
      active: false,
      status: 'idle',
      root: '',
      projectName: '',
      daemonUrl: '',
      daemonVersion: '',
      steps: {},
      languages: [],
      frontend: null,
      backend: null,
      logs: []
    };
  }
  return {
    active: Boolean(integration.active),
    status: integration.status,
    root: integration.root,
    projectName: integration.projectName,
    startedAt: integration.startedAt,
    daemonUrl: integration.daemonUrl,
    daemonVersion: integration.daemonVersion || '',
    steps: { ...integration.steps },
    languages: (integration.languages || []).map((item) => ({ ...item })),
    frontend: integration.frontend ? { ...integration.frontend } : null,
    backend: integration.backend ? { ...integration.backend } : null,
    logs: integration.logs.slice(-160)
  };
}

function emitIntegration() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('integration:event', integrationSnapshot());
  }
}

function integrationLog(message) {
  if (!integration) return;
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  integration.logs.push(`[${time}] ${String(message || '')}`);
  if (integration.logs.length > 400) {
    integration.logs.splice(0, integration.logs.length - 400);
  }
  emitIntegration();
}

function setIntegrationStep(name, status, text) {
  if (!integration) return;
  integration.steps[name] = { status, text };
  emitIntegration();
}

function setFrontendState(patch) {
  if (!integration) return;
  integration.frontend = { ...(integration.frontend || {}), ...patch };
  emitIntegration();
}

function setBackendState(patch) {
  if (!integration) return;
  integration.backend = { ...(integration.backend || {}), ...patch };
  emitIntegration();
}

function setLanguageState(id, patch) {
  if (!integration) return;
  const item = (integration.languages || []).find((entry) => entry.id === id);
  if (!item) return;
  Object.assign(item, patch);
  emitIntegration();
}

function openFrontendAfterBackend() {
  if (integration && integration.frontend && integration.frontend.status === 'running') {
    setFrontendState({ message: '已启动，后端已连接' });
  }
  const pending = pendingFrontendOpen;
  if (!pending) return;
  setTimeout(() => {
    if (pendingFrontendOpen === pending) pending();
  }, 300);
}

async function openFrontendWhenBackendReady() {
  if (backendOpenPending) return;
  backendOpenPending = true;
  const port = backendPortValue || 8081;
  const deadline = Date.now() + 120000;
  try {
    while (integration && integration.active && Date.now() < deadline) {
      if (await portListening(port)) {
        backendPortOpen = true;
        if (integration.backend && integration.backend.status === 'attached') {
          setFrontendState({ message: '已启动，后端已连接' });
        }
        openFrontendAfterBackend();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (integration && integration.active) {
      integrationLog(`后端端口 ${port} 在 120 秒内仍未监听；先不自动打开前端，可点「打开前端页面」。`);
    }
  } finally {
    backendOpenPending = false;
  }
}

function findFreePort(start = 5174, limit = 30) {
  return new Promise((resolve) => {
    let port = start;
    const tryNext = () => {
      if (port > start + limit) {
        resolve(0);
        return;
      }
      const server = net.createServer();
      server.once('error', () => {
        port += 1;
        tryNext();
      });
      server.listen(port, '127.0.0.1', () => {
        const picked = server.address().port;
        server.close(() => resolve(picked));
      });
    };
    tryNext();
  });
}

function javaExecutable() {
  const home = process.env.JAVA_HOME;
  if (home) {
    const candidate = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'java.exe' : 'java';
}

function agentJarForAttach() {
  const jar = runtimePaths().agentJar;
  if (!fs.existsSync(jar)) {
    throw new Error(`找不到 Agent jar：${jar}\n请先执行 npm run agent:build，或重新安装客户端`);
  }
  if (!/[^\x00-\x7F]/.test(jar)) return jar;
  const dir = path.join(app.getPath('temp'), 'xunji-agent');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'xunji-agent.jar');
  const sourceStat = fs.statSync(jar);
  if (attachJarCache.source === jar
    && attachJarCache.target === target
    && attachJarCache.mtimeMs === sourceStat.mtimeMs
    && fs.existsSync(target)) {
    return target;
  }
  fs.copyFileSync(jar, target);
  attachJarCache = { source: jar, target, mtimeMs: sourceStat.mtimeMs };
  return target;
}

function runJavaAttacher(jar, command, args, timeoutMs = 30000) {
  if (!integration) return Promise.reject(new Error('自动接入未启动'));
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(javaExecutable(), [
      '-cp', jar,
      'com.xunji.agent.Attacher',
      command,
      ...args
    ], {
      cwd: integration.root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(new Error(`attach helper 超时（${command}）`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      const message = err && err.code === 'ENOENT'
        ? '未找到 java。请安装 JDK 17+，并把 JAVA_HOME/bin 加入 PATH'
        : String(err);
      finish(new Error(message));
    });
    child.on('close', (code) => {
      if (code === 0) {
        finish(null, stdout.trim());
      } else {
        finish(new Error((stderr || stdout || `attach helper exit ${code}`).trim().slice(-2000)));
      }
    });
  });
}

async function runAttacher(command, args, timeoutMs = 30000) {
  const jar = agentJarForAttach();
  return runJavaAttacher(jar, command, args, timeoutMs);
}

function taskkillPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const file = path.join(root, 'System32', 'taskkill.exe');
  return fs.existsSync(file) ? file : 'taskkill';
}

function killProcessTree(child) {
  if (!child || child.killed) return Promise.resolve();
  if (process.platform === 'win32' && child.pid) {
    return new Promise((resolve) => {
      const killer = spawn(taskkillPath(), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      killer.on('close', (code) => {
        if (code !== 0) {
          try { process.kill(child.pid); } catch { /* ignore */ }
        }
        resolve();
      });
      killer.on('error', () => {
        try { process.kill(child.pid); } catch { /* ignore */ }
        resolve();
      });
    });
  }
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  return Promise.resolve();
}

async function detectBackendPort(backend) {
  if (!backend) return 8081;
  const candidates = [
    path.join(backend.root, 'src', 'main', 'resources', 'application.properties'),
    path.join(backend.root, 'src', 'main', 'resources', 'application.yml'),
    path.join(backend.root, 'src', 'main', 'resources', 'application.yaml'),
    path.join(backend.root, 'application.properties'),
    path.join(backend.root, 'application.yml')
  ];
  for (const file of candidates) {
    const text = await readText(file);
    if (!text) continue;
    const match = text.match(/(?:server\.port\s*[:=]\s*|server:\s*[\s\S]{0,160}?port:\s*)(\d{2,5})/);
    if (match) return Number(match[1]);
  }
  return 8081;
}

function portListening(port, timeout = 1200) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function backendStartPlan(backend) {
  if (!backend) return null;
  const isWin = process.platform === 'win32';
  if (backend.jar && fs.existsSync(backend.jar)) {
    return {
      command: javaExecutable(),
      args: ['-jar', backend.jar],
      cwd: backend.root,
      label: `java -jar ${path.basename(backend.jar)}`
    };
  }
  if (backend.build === 'maven') {
    const mvnw = path.join(backend.root, isWin ? 'mvnw.cmd' : 'mvnw');
    if (fs.existsSync(mvnw)) {
      return {
        command: isWin ? 'cmd.exe' : mvnw,
        args: isWin ? ['/d', '/s', '/c', `"${mvnw}" spring-boot:run`] : ['spring-boot:run'],
        cwd: backend.root,
        label: 'mvnw spring-boot:run'
      };
    }
  }
  if (backend.build === 'gradle') {
    const gradlew = path.join(backend.root, isWin ? 'gradlew.bat' : 'gradlew');
    if (fs.existsSync(gradlew)) {
      return {
        command: isWin ? 'cmd.exe' : gradlew,
        args: isWin ? ['/d', '/s', '/c', `"${gradlew}" bootRun`] : ['bootRun'],
        cwd: backend.root,
        label: 'gradlew bootRun'
      };
    }
  }
  return null;
}

async function startBackendAuto(backend, generation) {
  if (!integration || !integration.active || generation !== integrationGeneration) return;
  if (!backend) return;
  if (integrationBackendChild) return;
  if (integration.backend && integration.backend.status === 'attached') return;
  if (integration.backend && integration.backend.candidates && integration.backend.candidates.length) {
    integrationLog('已发现项目内的 Java 进程，等待附加，不重复启动。');
    setBackendState({ status: 'waiting', message: '已发现 Java 进程，等待附加…' });
    return;
  }

  const port = backendPortValue || (await detectBackendPort(backend));
  if (await portListening(port)) {
    integrationLog(`后端端口 ${port} 已在监听，不重复启动；等待扫描并附加 Agent。`);
    setBackendState({ status: 'waiting', message: `端口 ${port} 已监听，等待附加 JVM…` });
    return;
  }

  const plan = backendStartPlan(backend);
  if (!plan) {
    integrationLog('未找到可自动启动的后端方式（缺可执行 jar / mvnw / gradlew），请手动启动后端。');
    setBackendState({ status: 'waiting', message: '未找到可自动启动的后端方式，请手动启动' });
    return;
  }

  setIntegrationStep('backend', 'running', `正在启动后端（${plan.label}）`);
  setBackendState({ status: 'starting', message: `正在启动后端：${plan.label}` });
  integrationLog(`后端未运行，自动启动：${plan.label}（cwd=${plan.cwd}）`);

  let child;
  try {
    child = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      env: { ...process.env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    setBackendState({ status: 'error', message });
    setIntegrationStep('backend', 'error', message);
    integrationLog(`后端启动失败：${message}`);
    return;
  }

  integrationBackendChild = child;
  const tail = [];
  let buffer = '';
  let decoder = null;
  const decodeChunk = (chunk) => {
    if (!decoder) {
      try {
        decoder = new TextDecoder(process.platform === 'win32' ? 'gbk' : 'utf-8');
      } catch {
        decoder = null;
      }
    }
    if (!decoder) return chunk.toString('utf8');
    return decoder.decode(chunk, { stream: true });
  };
  const pushBackendLog = (chunk) => {
    buffer += String(chunk);
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const raw of lines) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
      if (!line) continue;
      tail.push(line);
      if (tail.length > 20) tail.shift();
      if (/^at\s+/.test(line)) continue;
      if (!/ERROR|WARN|Started|Tomcat|Netty|port|Exception|APPLICATION FAILED|HikariPool|Profiles|Failed to|Caused by/i.test(line)) continue;
      integrationLog(`[backend] ${line.slice(0, 300)}`);
    }
  };
  child.stdout.on('data', (buf) => pushBackendLog(decodeChunk(buf)));
  child.stderr.on('data', (buf) => pushBackendLog(decodeChunk(buf)));

  const timer = setTimeout(() => {
    if (!integration || !integration.active || integrationBackendChild !== child) return;
    if (integration.backend && integration.backend.status === 'attached') return;
    setBackendState({ status: 'warn', message: '后端启动超过 120 秒仍未连上 Agent，请查看日志' });
    setIntegrationStep('backend', 'warn', '后端启动超过 120 秒');
    integrationLog('后端启动超过 120 秒仍未附加 Agent；可能是首次启动较慢或端口/配置有误。');
  }, 120000);

  child.on('error', (err) => {
    clearTimeout(timer);
    if (integrationBackendChild === child) integrationBackendChild = null;
    const message = String(err && err.message ? err.message : err);
    setBackendState({ status: 'error', message });
    setIntegrationStep('backend', 'error', message);
    integrationLog(`后端进程启动失败：${message}`);
  });

  child.on('close', (code) => {
    clearTimeout(timer);
    if (integrationBackendChild === child) integrationBackendChild = null;
    if (!integration || !integration.active) return;
    if (integration.backend && integration.backend.status === 'attached') return;
    const last = tail.slice(-4).join(' / ');
    setBackendState({ status: 'error', message: `后端进程退出（exit ${code}）` });
    setIntegrationStep('backend', 'error', `后端退出 ${code}`);
    integrationLog(`后端进程退出：code=${code}${last ? `；最后输出：${last.slice(0, 400)}` : ''}`);
  });
}


function frontendHasVite(frontend) {
  if (!frontend) return false;
  if (fs.existsSync(path.join(frontend.root, 'node_modules', 'vite', 'package.json'))) return true;
  try {
    require.resolve('vite/package.json', { paths: [frontend.root] });
    return true;
  } catch {
    return false;
  }
}

function packageManagerFor(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(root, 'bun.lockb')) || fs.existsSync(path.join(root, 'bun.lock'))) return 'bun';
  return 'npm';
}

function installCommandFor(pm) {
  if (pm === 'pnpm') return { command: 'pnpm', args: ['install', '--lockfile=false'] };
  if (pm === 'yarn') return { command: 'yarn', args: ['install', '--no-lockfile'] };
  if (pm === 'bun') return { command: 'bun', args: ['install', '--no-save'] };
  return { command: 'npm', args: ['install', '--no-package-lock', '--no-audit', '--no-fund'] };
}

async function startFrontendProbe(project, daemon) {
  const frontend = project && project.frontend;
  if (!frontend) {
    setIntegrationStep('frontend', 'skip', '未识别 Vite 前端');
    return;
  }
  if (!fs.existsSync(path.join(frontend.root, 'package.json'))) {
    setIntegrationStep('frontend', 'error', '前端缺少 package.json');
    integrationLog(`前端目录无效：${frontend.root}`);
    return;
  }
  if (!frontendHasVite(frontend)) {
    setFrontendState({
      status: 'needs-install',
      root: frontend.root,
      packageManager: packageManagerFor(frontend.root),
      message: '依赖未安装；点「安装依赖并启动」'
    });
    setIntegrationStep('frontend', 'warn', '依赖未安装');
    integrationLog('前端依赖未安装。自动接入不会偷偷改 lockfile；点一下即可安装并启动。');
    return;
  }

  const paths = runtimePaths();
  if (!fs.existsSync(paths.probeLauncher)) {
    setIntegrationStep('frontend', 'error', `找不到探针启动器：${paths.probeLauncher}`);
    return;
  }

  const port = await findFreePort(5174);
  if (!port) {
    setIntegrationStep('frontend', 'error', '5174-5204 端口都被占用');
    return;
  }
  const backendPort = await detectBackendPort(project.backend);
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    XUNJI_DAEMON: daemon.url,
    XUNJI_PORT: String(port)
  };
  if (project.backend) {
    env.XUNJI_PROXY_TARGET = `http://127.0.0.1:${backendPort}`;
  }

  let url = `http://127.0.0.1:${port}/`;
  const child = spawn(process.execPath, [paths.probeLauncher, frontend.root], {    cwd: project.root,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  integrationFrontendChild = child;
  setFrontendState({ status: 'starting', root: frontend.root, url, port, pid: child.pid, message: '正在启动 Vite…' });
  setIntegrationStep('frontend', 'running', `启动中 ${url}`);
  integrationLog(`启动前端探针：${frontend.root} → ${url}`);

  let opened = false;
  let heldLogged = false;
  const backendExpected = Boolean(project.backend);
  const backendReady = () => {
    if (!backendExpected) return true;
    const state = integration && integration.backend;
    return Boolean(state && state.status === 'attached' && state.probe && backendPortOpen);
  };
  const openPage = () => {
    if (pendingFrontendOpen !== openPage) return;
    if (opened || !integration || !integration.active) return;
    if (integration.frontend && integration.frontend.status === 'error') return;
    if (!backendReady()) {
      if (!heldLogged) {
        heldLogged = true;
        integrationLog('后端还没连上 Agent，先不自动打开前端页面；检测到后端 JVM 并连上 Agent、端口就绪后会自动打开，也可以点「打开前端页面」。');
      }
      return;
    }
    opened = true;
    heldLogged = false;
    if (integration.frontend) integration.frontend.opened = true;
    if (pendingFrontendOpen === openPage) pendingFrontendOpen = null;
    shell.openExternal(url).catch(() => {});
  };
  pendingFrontendOpen = openPage;

  let buffer = '';
  let proxyWarned = false;
  const pushLog = (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const raw of lines) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
      if (!line) continue;
      if (/crashpad|disk_cache|gpu_disk_cache/i.test(line)) continue;
      // 后端未启动时，Vite 每次请求都会打一段代理错误；只提示一次，避免刷屏
      if (/http proxy error|^Error: connect ECONN|^Error: read ECONN/i.test(line)) {
        if (!proxyWarned) {
          proxyWarned = true;
          integrationLog('后端未启动，Vite 代理暂时连不上；启动后端后会自动恢复。');
        }
        continue;
      }
      if (/^at\s+(TCPConnectWrap|process\.processTicksAndRejections|async\b)|^at\s+.*node:(net|internal)/.test(line)) continue;
      integrationLog(`[vite] ${line}`);
      const match = line.match(/\[xunji\]\s+ready\s+url=(\S+)/);
      if (match && match[1]) {
        url = match[1];
        setFrontendState({
          status: 'running',
          url,
          message: backendExpected && !backendReady() ? '已启动，等待后端' : '已启动'
        });
        setIntegrationStep('frontend', 'ok', `已启动 ${url}`);
        setTimeout(openPage, 200);
      }
    }
  };
  child.stdout.on('data', pushLog);
  child.stderr.on('data', pushLog);
  child.on('error', (err) => {
    setFrontendState({ status: 'error', message: String(err) });
    setIntegrationStep('frontend', 'error', String(err));
    integrationLog(`前端启动失败：${String(err)}`);
  });
  child.on('close', (code) => {
    if (integrationFrontendChild !== child) return;
    integrationFrontendChild = null;
    const failed = code !== 0 && integration && integration.active;
    setFrontendState({
      status: failed ? 'error' : 'stopped',
      message: failed ? `Vite 退出（exit ${code}）` : '已停止'
    });
    setIntegrationStep('frontend', failed ? 'error' : 'skip', failed ? `Vite 退出（exit ${code}）` : '已停止');
    integrationLog(`前端进程退出：${code}`);
  });

  setTimeout(openPage, 5000);
}

async function installFrontendDeps() {
  if (!integration || !integration.active || !integration.project || !integration.project.frontend) {
    throw new Error('当前没有可安装的前端项目');
  }
  if (integrationInstallChild) throw new Error('依赖安装已在进行中');
  const frontend = integration.project.frontend;
  const pm = packageManagerFor(frontend.root);
  const { command, args } = installCommandFor(pm);
  setIntegrationStep('frontend', 'running', `正在 ${pm} install…`);
  integrationLog(`安装前端依赖：${frontend.root}（${pm}）`);

  await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: frontend.root,
      windowsHide: true,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    integrationInstallChild = child;
    let output = '';
    const push = (chunk) => {
      output += chunk.toString('utf8');
      const lines = output.split(/\r?\n/);
      output = lines.pop() || '';
      for (const line of lines) {
        const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
        if (clean) integrationLog(`[install] ${clean}`);
      }
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => {
      integrationInstallChild = null;
      reject(new Error(err.code === 'ENOENT' ? `未找到 ${pm}` : String(err)));
    });
    child.on('close', (code) => {
      integrationInstallChild = null;
      if (code === 0) resolve();
      else reject(new Error(`${pm} install 失败（exit ${code}）`));
    });
  }).catch((err) => {
    setIntegrationStep('frontend', 'error', String(err.message || err));
    integrationLog(`依赖安装失败：${String(err.message || err)}`);
    throw err;
  });

  integrationLog('前端依赖安装完成，继续启动 Vite');
  await startFrontendProbe(integration.project, { url: integration.daemonUrl });
}

function probeIdOf(probe) {
  if (!probe) return '';
  return probe.id || probe.probeId || (probe.probe && probe.probe.id) || '';
}

async function waitForProbe(pid, timeoutMs = 8000) {
  const target = `jvm-${pid}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const daemon = await daemonStatus();
    const probes = daemon && daemon.status && Array.isArray(daemon.status.probes) ? daemon.status.probes : [];
    if (probes.some((probe) => probeIdOf(probe) === target)) return target;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return '';
}

async function attachBackend(candidate) {
  const project = integration && integration.project;
  const scope = (project && project.backend && project.backend.scope) || '';
  const jar = agentJarForAttach();
  const args = `scope=${scope},daemon=${integration.daemonUrl},sqlParams=on`;
  setBackendState({
    status: 'attaching',
    pid: candidate.pid,
    scope,
    command: candidate.command,
    message: '正在附加 Agent…'
  });
  setIntegrationStep('backend', 'running', `正在附加 PID ${candidate.pid}`);
  integrationLog(`检测到后端 JVM ${candidate.pid}，正在附加 Agent（scope=${scope || '空'}）`);

  await runJavaAttacher(jar, 'attach', [candidate.pid, jar, args], 30000);
  setBackendState({
    status: 'attached',
    pid: candidate.pid,
    scope,
    message: `Agent 已附加到 PID ${candidate.pid}`
  });
  setIntegrationStep('backend', 'ok', `Agent 已附加 PID ${candidate.pid}`);
  integrationLog(`Agent 已附加到 PID ${candidate.pid}；等待 jvm-${candidate.pid} 心跳`);

  const probe = await waitForProbe(candidate.pid, 8000);
  if (probe) {
    setBackendState({ status: 'attached', probe, message: `已连接 ${probe}` });
    setIntegrationStep('backend', 'ok', `已连接 ${probe}`);
    integrationLog(`后端探针已上线：${probe}`);
    openFrontendWhenBackendReady().catch(() => {});
  } else {
    setBackendState({
      status: 'warn',
      probe: '',
      message: `Agent 已加载到 PID ${candidate.pid}，但当前守护进程还没收到心跳`
    });
    setIntegrationStep('backend', 'warn', `Agent 已加载，等待 jvm-${candidate.pid}`);
    integrationLog(`Agent 已加载，但暂未看到 jvm-${candidate.pid} 心跳；请触发一次请求`);
  }
}

async function scanBackend(force = false) {
  if (!integration || !integration.active || !integration.project || !integration.project.backend) return;
  if (integrationScanning) return;
  if (!force && integration.backend && integration.backend.status === 'attached') return;
  integrationScanning = true;
  try {
    const raw = await runAttacher('scan', [integration.root], 30000);
    const line = raw.split(/\r?\n/).reverse().find((item) => item.trim().startsWith('['));
    let candidates = [];
    try { candidates = JSON.parse(line || '[]'); } catch { candidates = []; }
    if (!Array.isArray(candidates)) candidates = [];
    integration.backend.candidates = candidates.map((item) => ({
      pid: item.pid,
      command: item.command,
      agent: Boolean(item.agent)
    }));

    if (!candidates.length) {
      const current = integration.backend && integration.backend.status;
      if (current === 'starting' || current === 'error') return;
      setBackendState({ status: 'waiting', message: '等待后端 JVM…' });
      setIntegrationStep('backend', 'waiting', '等待后端 JVM');
      return;
    }
    const attached = candidates.find((item) => item.agent);
    if (attached) {
      const probe = await waitForProbe(attached.pid, 2000);
      if (probe) {
        setBackendState({ status: 'attached', pid: attached.pid, probe, message: `已连接 ${probe}` });
        setIntegrationStep('backend', 'ok', `已连接 ${probe}`);
        openFrontendWhenBackendReady().catch(() => {});
      } else {
        setBackendState({
          status: 'warn',
          pid: attached.pid,
          probe: '',
          message: `Agent 已加载到 PID ${attached.pid}，但没有连到当前守护进程；请重启后端`
        });
        setIntegrationStep('backend', 'warn', 'Agent 已加载，未连接当前守护进程');
      }
      return;
    }
    await attachBackend(candidates[0]);
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    if (!integration.backend || integration.backend.lastError !== message) {
      integrationLog(`后端自动附加失败：${message}`);
    }
    setBackendState({ status: 'warn', lastError: message, message: `等待重试：${message}` });
    setIntegrationStep('backend', 'warn', '等待重试');
  } finally {
    integrationScanning = false;
  }
}

function scheduleBackendScan() {
  if (integrationTimer) clearInterval(integrationTimer);
  scanBackend(true).catch(() => {});
  integrationTimer = setInterval(() => {
    if (!integration || !integration.active) return;
    scanBackend().catch(() => {});
  }, 5000);
}

function languagePaths() {
  const paths = runtimePaths();
  return {
    nodeProbe: paths.nodeProbe,
    pyProbe: paths.pyProbe,
    goProbe: paths.goProbe,
    rustProbe: paths.rustProbe,
    nativeProbe: paths.nativeProbe
  };
}

async function startLanguage(id, token = integrationGeneration) {
  if (token !== integrationGeneration) return null;
  if (!integration || !integration.active) return null;
  const item = (integration.languages || []).find((entry) => entry.id === id);
  if (!item || item.id === 'java') return null;
  if (!item.auto) {
    setLanguageState(id, { status: 'manual', message: item.reason || '需要手动接入' });
    setIntegrationStep(`lang:${id}`, 'skip', item.reason || '需要手动接入');
    return null;
  }
  const existing = integrationLangChildren.get(id);
  if (existing) {
    integrationLangChildren.delete(id);
    await existing.stop().catch(() => {});
  }
  setLanguageState(id, { status: 'starting', pid: 0, message: '正在启动…' });
  setIntegrationStep(`lang:${id}`, 'running', '正在启动');
  integrationLog(`[${id}] ${item.entry && item.entry.label ? item.entry.label : '启动探针'}`);
  try {
    const handle = await langRun.start(item, {
      root: integration.root,
      daemonUrl: integration.daemonUrl,
      paths: languagePaths(),
      log: (message) => integrationLog(String(message)),
      onClose: (code) => {
        integrationLangChildren.delete(id);
        if (!integration || !integration.active) return;
        const ok = code === 0;
        setLanguageState(id, {
          status: ok ? 'done' : 'error',
          pid: 0,
          message: ok ? '已运行并退出' : `退出码 ${code}`
        });
        setIntegrationStep(`lang:${id}`, ok ? 'ok' : 'error', ok ? '已运行并退出' : `退出码 ${code}`);
        integrationLog(`[${id}] 进程退出，代码 ${code}`);
      }
    });
    if (token !== integrationGeneration) {
      await handle.stop().catch(() => {});
      return null;
    }
    integrationLangChildren.set(id, handle);
    const pid = handle.child && handle.child.pid ? handle.child.pid : 0;
    setLanguageState(id, { status: 'running', pid, message: '运行中' });
    setIntegrationStep(`lang:${id}`, 'ok', pid ? `运行中 PID ${pid}` : '运行中');
    integrationLog(`[${id}] 已启动${pid ? `，PID ${pid}` : ''}`);
    return handle;
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    setLanguageState(id, { status: 'error', pid: 0, message });
    setIntegrationStep(`lang:${id}`, 'error', message);
    integrationLog(`[${id}] 启动失败：${message}`);
    return null;
  }
}

async function startLanguages(token = integrationGeneration) {
  const items = (integration && integration.languages ? integration.languages : []).filter((item) => item.id !== 'java');
  for (const item of items) {
    if (token !== integrationGeneration || !integration || !integration.active) return;
    if (!item.auto) {
      setLanguageState(item.id, { status: 'manual', message: item.reason || '需要手动接入' });
      setIntegrationStep(`lang:${item.id}`, 'skip', item.reason || '需要手动接入');
      continue;
    }
    await startLanguage(item.id, token);
  }
}

async function stopLanguage(id) {
  const handle = integrationLangChildren.get(id);
  if (!handle) return false;
  integrationLangChildren.delete(id);
  await handle.stop().catch(() => {});
  setLanguageState(id, { status: 'stopped', pid: 0, message: '已停止' });
  setIntegrationStep(`lang:${id}`, 'skip', '已停止');
  return true;
}

async function stopLanguages() {
  const ids = [...integrationLangChildren.keys()];
  for (const id of ids) {
    await stopLanguage(id);
  }
}

async function stopIntegration() {
  integrationGeneration += 1;
  pendingFrontendOpen = null;
  backendPortOpen = false;
  backendOpenPending = false;
  await stopLanguages();
  if (integrationTimer) {
    clearInterval(integrationTimer);
    integrationTimer = null;
  }
  if (integrationBackendChild) {
    const child = integrationBackendChild;
    integrationBackendChild = null;
    await killProcessTree(child);
  }
  if (integrationInstallChild) {
    await killProcessTree(integrationInstallChild);
    integrationInstallChild = null;
  }
  if (integrationFrontendChild) {
    const child = integrationFrontendChild;
    integrationFrontendChild = null;
    await killProcessTree(child);
  }
  if (integration) {
    integration.active = false;
    integration.status = 'stopped';
    if (integration.frontend) integration.frontend.status = 'stopped';
    if (integration.backend) {
      integration.backend.status = 'stopped';
      integration.backend.message = '已停止接入';
    }
    setIntegrationStep('frontend', 'skip', '已停止');
    setIntegrationStep('backend', 'skip', '已停止监听');
    integrationLog('自动接入已停止');
    emitIntegration();
  }
  return integrationSnapshot();
}

async function autoIntegrate(rootInput) {
  if (integrationStarting) return integrationSnapshot();
  integrationStarting = true;
  const root = path.resolve(String(rootInput || ''));
  let project;
  try {
    project = await detectProject(root);
    await stopIntegration();
  } catch (err) {
    integrationStarting = false;
    throw err;
  }

  integration = {
    active: true,
    status: 'starting',
    root,
    project,
    projectName: project.name,
    startedAt: new Date().toISOString(),
    daemonUrl: '',
    daemonVersion: '',
    steps: {
      daemon: { status: 'running', text: '正在启动守护进程' },
      frontend: { status: 'pending', text: '等待检测前端' },
      backend: { status: 'pending', text: '等待检测后端' },
      ...Object.fromEntries((project.languages || [])
        .filter((item) => item.id !== 'java')
        .map((item) => [`lang:${item.id}`, { status: 'pending', text: '等待启动' }]))
    },
    languages: (project.languages || []).map((item) => ({
      ...item,
      status: item.id === 'java' ? 'agent' : (item.auto ? 'pending' : 'manual'),
      message: item.id === 'java' ? '由 Java Agent 接入' : (item.auto ? '等待启动' : (item.reason || '需要手动接入'))
    })),
    frontend: null,
    backend: { status: 'idle', candidates: [] },
    logs: []
  };
  integrationGeneration += 1;
  const generation = integrationGeneration;
  emitIntegration();
  integrationLog(`开始自动接入：${project.name}`);
  integrationLog(`项目根目录：${root}`);
  const detectedLangs = (project.languages || []).map((item) => `${item.label}(${item.files})`).join(' / ');
  integrationLog(`语言成分：${detectedLangs || '未检测到'}`);

  try {
    const cfg = loadConfig();
    const daemon = await startDaemon(cfg.daemonPort, root);
    integration.daemonUrl = daemon.url;
    integration.daemonVersion = (daemon.status && daemon.status.version) || '';
    const clientVersion = app.getVersion();
    if (integration.daemonVersion && integration.daemonVersion !== clientVersion) {
      setIntegrationStep('daemon', 'warn', `在线 ${daemon.url} · 守护进程 ${integration.daemonVersion} ≠ 客户端 ${clientVersion}`);
      integrationLog(`守护进程版本 ${integration.daemonVersion} 与客户端 ${clientVersion} 不一致；升级后首次使用请先停止守护进程再重新自动接入，否则索引可能缺失。`);
    } else if (daemon.workspaceError) {
      setIntegrationStep('daemon', 'warn', `在线 ${daemon.url} · 工作区同步失败`);
      integrationLog(`守护进程工作区同步失败：${daemon.workspaceError}`);
    } else {
      setIntegrationStep('daemon', 'ok', `守护进程在线 ${daemon.url}`);
      integrationLog(`守护进程在线：${daemon.url}`);
    }

    await startFrontendProbe(project, daemon);

    startLanguages(generation).catch((err) => {
      integrationLog(`语言探针启动异常：${String(err && err.message ? err.message : err)}`);
    });

    if (project.backend) {
      backendPortValue = await detectBackendPort(project.backend);
      backendPortOpen = await portListening(backendPortValue);
      setIntegrationStep('backend', 'waiting', backendPortOpen ? '等待附加后端 JVM' : '准备启动后端');
      setBackendState({
        status: 'waiting',
        candidates: [],
        message: backendPortOpen ? `端口 ${backendPortValue} 已监听，等待附加 JVM…` : '后端未运行，准备自动启动'
      });
      scheduleBackendScan();
      setTimeout(() => {
        startBackendAuto(project.backend, generation).catch((err) => {
          integrationLog(`后端自动启动异常：${String(err && err.message ? err.message : err)}`);
        });
      }, 2500);
    } else {
      setIntegrationStep('backend', 'skip', '未识别 Java 后端');
    }

    integration.status = 'running';
    emitIntegration();
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    integration.status = 'error';
    setIntegrationStep('daemon', 'error', message);
    integrationLog(`自动接入失败：${message}`);
  }
  integrationStarting = false;
  return integrationSnapshot();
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
6. 输出尽量结构化，但不要为了结构而堆标题。
7. 默认优先依据下方提供的项目摘要、当前文件和选中代码回答，不要主动调用工具或执行命令；只有用户明确要求运行、验证或查看未提供的文件时，才说明需要进一步读取。`;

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
    if (typeof patch.autoIntegrate === 'boolean') cfg.autoIntegrate = patch.autoIntegrate;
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

  ipcMain.handle('agents:detect', () => {
    const detected = agentCli.detectAgents();
    const cfg = loadConfig();
    // 保存过的 Agent 可能装在自定义目录（不在 PATH），用其命令路径补齐检测结果。
    for (const agent of (cfg.agents || [])) {
      const type = String(agent.type || '');
      if (!type || !detected[type] || detected[type].installed) continue;
      const command = String(agent.command || '').trim();
      if (!command || !/[\\/]/.test(command) || !fs.existsSync(command)) continue;
      detected[type] = { ...detected[type], installed: true, path: command, saved: true };
    }
    return detected;
  });
  ipcMain.handle('agents:pick-install-dir', async (_event, type) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Agent 安装目录',
      defaultPath: app.getPath('userData'),
      buttonLabel: '安装到这里',
      properties: ['openDirectory']
    });
    return result.canceled ? '' : (result.filePaths[0] || '');
  });
  ipcMain.handle('agents:install', async (_event, payload) => {
    const type = String(payload && payload.type || '').trim();
    if (!type) throw new Error('缺少 Agent 类型');
    const prefix = String(payload && payload.prefix || '').trim()
      || path.join(app.getPath('userData'), 'agents', type);
    return agentCli.installAgent({ type, prefix });
  });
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

  ipcMain.handle('integration:start', async (_event, payload) => {
    const root = payload && payload.root;
    if (!root) throw new Error('请先打开一个项目');
    return autoIntegrate(root);
  });
  ipcMain.handle('integration:stop', () => stopIntegration());
  ipcMain.handle('integration:status', () => integrationSnapshot());
  ipcMain.handle('integration:lang-start', async (_event, id) => {
    await startLanguage(String(id || ''));
    return integrationSnapshot();
  });
  ipcMain.handle('integration:lang-stop', async (_event, id) => {
    await stopLanguage(String(id || ''));
    return integrationSnapshot();
  });
  ipcMain.handle('integration:scan-backend', () => scanBackend(true));
  ipcMain.handle('integration:install-frontend', () => installFrontendDeps());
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

let quitting = false;

app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  const finish = () => {
    if (managedDaemon && managedDaemon.child && managedDaemon.child.pid) {
      try {
        spawn(taskkillPath(), ['/PID', String(managedDaemon.child.pid), '/T', '/F'], { windowsHide: true });
      } catch { /* ignore */ }
    }
    app.quit();
  };
  Promise.race([
    stopIntegration().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 3000))
  ]).finally(finish);
});
