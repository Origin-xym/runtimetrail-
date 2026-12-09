import { bridge, hasBridge } from './bridge.js';
import { state, setState, projectRoot, daemonUrl } from './state.js';
import { navigate } from './router.js';
import { setProject, setDaemon, setModelStatus } from './shell.js';
import { toast } from './utils.js';

let cloneListenerReady = false;

function ensureCloneListener() {
  if (cloneListenerReady || !hasBridge()) return;
  cloneListenerReady = true;
  bridge().onCloneProgress((log) => {
    state.cloneLog = String(log || '');
    window.dispatchEvent(new CustomEvent('xunji:clone-progress', { detail: state.cloneLog }));
  });
}

export async function refreshDaemon() {
  if (!hasBridge()) return null;
  try {
    const daemon = await bridge().daemonStatus(state.config && state.config.daemonPort);
    setDaemon(daemon);
    setState({ daemon });
    return daemon;
  } catch (err) {
    setDaemon({ connected: false, url: daemonUrl(), error: err.message || String(err) });
    return null;
  }
}

export async function applyProject(project, { nav = true, sync = true } = {}) {
  if (!project || !project.root) throw new Error('项目信息不完整');
  setState({
    project,
    tree: null,
    treeTruncated: false,
    treeCount: project.fileCount || 0,
    currentFile: null,
    currentLine: 1,
    currentEndLine: 1,
    fileError: '',
    aiMessages: [],
    aiBusy: false,
    aiError: '',
    selectedTraceId: null,
    traceDetail: null,
    selectedNode: null
  });
  setProject(project);
  if (nav) navigate('project');

  try {
    const result = await bridge().getTree(project.root);
    const expandedDirs = new Set();
    for (const node of result.tree || []) {
      if (node.type === 'dir') expandedDirs.add(node.rel);
    }
    setState({
      tree: result.tree || [],
      treeTruncated: Boolean(result.truncated),
      treeCount: result.count || 0,
      expandedDirs
    });
    window.dispatchEvent(new CustomEvent('xunji:tree-loaded'));
  } catch (err) {
    toast(`读取文件树失败：${err.message || err}`, 'err');
  }

  if (sync) {
    syncWorkspace().catch((err) => {
      if (state.daemon && state.daemon.connected) toast(`同步守护进程工作区失败：${err.message || err}`, 'warn');
    });
  }

  if (state.config && state.config.autoIntegrate !== false) {
    startIntegration({ silent: false }).catch((err) => {
      toast(`自动接入启动失败：${err.message || err}`, 'warn', 5000);
    });
  }
  return project;
}

export async function openProjectFlow() {
  if (!hasBridge()) return;
  try {
    const project = await bridge().pickProject();
    if (!project) return;
    await applyProject(project);
  } catch (err) {
    toast(`打开项目失败：${err.message || err}`, 'err');
  }
}

export async function openRecent(item) {
  if (!item || !item.root) return;
  try {
    const project = await bridge().openProject(item.root);
    await applyProject(project);
  } catch (err) {
    toast(`打开最近项目失败：${err.message || err}`, 'err');
  }
}

export async function cloneProject(url, parent) {
  ensureCloneListener();
  if (!url || !String(url).trim()) {
    toast('请填写 Git 地址', 'warn');
    return null;
  }
  setState({ cloneBusy: true, cloneLog: '' });
  window.dispatchEvent(new CustomEvent('xunji:clone-state'));
  try {
    const project = await bridge().cloneProject({ url: String(url).trim(), parent: parent || undefined });
    if (!project) return null;
    await applyProject(project);
    toast(`已克隆并打开 ${project.name}`, 'ok');
    return project;
  } catch (err) {
    toast(`克隆失败：${err.message || err}`, 'err');
    return null;
  } finally {
    setState({ cloneBusy: false });
    window.dispatchEvent(new CustomEvent('xunji:clone-state'));
  }
}

export async function refreshTree() {
  const root = projectRoot();
  if (!root) return;
  try {
    const result = await bridge().getTree(root);
    setState({
      tree: result.tree || [],
      treeTruncated: Boolean(result.truncated),
      treeCount: result.count || 0
    });
    window.dispatchEvent(new CustomEvent('xunji:tree-loaded'));
  } catch (err) {
    toast(`刷新文件树失败：${err.message || err}`, 'err');
  }
}

export async function openFile(file, line = 1, { nav = true, endLine = 0 } = {}) {
  const root = projectRoot();
  if (!root) {
    toast('请先打开一个项目', 'warn');
    return null;
  }
  if (!file) return null;
  try {
    const current = await bridge().readFile(root, file);
    const start = Math.max(1, Number(line) || 1);
    const end = Math.max(start, Number(endLine) || start);
    setState({
      currentFile: current,
      currentLine: start,
      currentEndLine: end,
      fileError: ''
    });
    if (nav) navigate('project');
    window.dispatchEvent(new CustomEvent('xunji:file-open', { detail: current }));
    return current;
  } catch (err) {
    const message = err.message || String(err);
    setState({ fileError: `${file}：${message}` });
    window.dispatchEvent(new CustomEvent('xunji:file-error'));
    toast(`打开文件失败：${message}`, 'err');
    return null;
  }
}

export async function syncWorkspace() {
  const root = projectRoot();
  if (!root) return null;
  const daemon = await refreshDaemon();
  if (!daemon || !daemon.connected) return null;
  try {
    const result = await bridge().setWorkspace({ url: daemon.url, roots: [root] });
    await refreshDaemon();
    return result;
  } catch (err) {
    throw err;
  }
}

export async function startDaemon() {
  const root = projectRoot();
  try {
    const result = await bridge().daemonStart({
      port: state.config && state.config.daemonPort,
      workspace: root || undefined
    });
    setDaemon(result);
    setState({ daemon: result });
    if (result.connected) toast('守护进程已启动', 'ok');
    return result;
  } catch (err) {
    toast(`启动守护进程失败：${err.message || err}`, 'err');
    return null;
  }
}

export async function startIntegration({ silent = false } = {}) {
  const root = projectRoot();
  if (!root) {
    if (!silent) toast('请先打开一个项目', 'warn');
    return null;
  }
  if (!silent) toast('正在自动接入…', 'ok');
  try {
    const result = await bridge().integrationStart({ root });
    setState({ integration: result });
    if (!silent) toast('自动接入已启动', 'ok');
    return result;
  } catch (err) {
    toast(`自动接入失败：${err.message || err}`, 'err', 6000);
    return null;
  }
}

export async function stopDaemon() {
  try {
    await bridge().daemonStop();
    await refreshDaemon();
    toast('已停止客户端托管的守护进程', 'ok');
  } catch (err) {
    toast(`停止失败：${err.message || err}`, 'err');
  }
}

export async function saveConfig(patch) {
  const cfg = await bridge().saveConfig(patch);
  setState({ config: cfg });
  setModelStatus(cfg);
  return cfg;
}

export async function exportTrace(traceId) {
  try {
    const result = await bridge().exportTrace({ url: daemonUrl(), traceId });
    if (result && result.saved) toast(`已导出：${result.path}`, 'ok', 5000);
    return result;
  } catch (err) {
    toast(`导出失败：${err.message || err}`, 'err');
    return null;
  }
}

export async function openExternal(url) {
  try {
    await bridge().openExternal(url);
  } catch (err) {
    toast(`打开链接失败：${err.message || err}`, 'err');
  }
}

export async function showItem(file) {
  try {
    await bridge().showItem(file);
  } catch (err) {
    toast(`定位文件失败：${err.message || err}`, 'err');
  }
}

export function initActions() {
  ensureCloneListener();
}
