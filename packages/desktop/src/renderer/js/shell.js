import { state } from './state.js';
import { esc, shortPath } from './utils.js';

const el = (id) => document.getElementById(id);

export function setTopbar(title, subtitle = '', actionsHtml = '') {
  el('pageTitle').textContent = title;
  el('pageSubtitle').textContent = subtitle;
  el('topbarActions').innerHTML = actionsHtml;
}

export function setProject(project) {
  const name = el('sidebarProjectName');
  const stack = el('sidebarProjectStack');
  const status = el('statusProject');
  const openButton = el('sidebarOpenProject');
  if (openButton) openButton.textContent = project ? '切换项目' : '打开项目';
  if (!project) {
    name.textContent = '尚未打开';
    stack.textContent = '打开一个本地目录开始';
    status.textContent = '未打开项目';
    return;
  }
  name.textContent = project.name || '未命名项目';
  name.title = project.root || '';
  stack.textContent = (project.stack || []).join(' · ') || '通用项目';
  status.textContent = shortPath(project.root || project.name, 76);
  status.title = project.root || '';
}

export function setDaemon(daemon) {
  state.daemon = daemon || null;
  const pill = el('daemonPill');
  const text = el('daemonPillText');
  const status = el('statusDaemon');
  const dot = pill.querySelector('.dot');
  if (!daemon) {
    pill.className = 'daemon-pill';
    dot.className = 'dot dot-idle';
    text.textContent = '守护进程检查中…';
    status.textContent = '守护进程：检查中';
    return;
  }
  if (daemon.connected) {
    pill.className = 'daemon-pill ok';
    dot.className = 'dot dot-ok';
    text.textContent = daemon.managed ? '守护进程运行中（客户端管理）' : '守护进程在线';
    const s = daemon.status || {};
    const traceCount = s.traceCount != null ? s.traceCount : (s.stats && s.stats.traceCount);
    status.textContent = `守护进程：${daemon.url}${traceCount != null ? ` · ${traceCount} 条轨迹` : ''}`;
    const indexEl = el('statusIndex');
    if (s.index && indexEl) {
      indexEl.textContent = `索引：${s.index.files || 0} 文件 / ${s.index.javaSymbols || 0} 符号`;
    }
    el('navTraceCount').hidden = false;
    el('navTraceCount').textContent = String(traceCount != null ? traceCount : 0);
  } else {
    pill.className = 'daemon-pill err';
    dot.className = 'dot dot-err';
    text.textContent = '守护进程未连接';
    status.textContent = `守护进程：${daemon.url || '未连接'}`;
    el('navTraceCount').hidden = true;
    const indexEl = el('statusIndex');
    if (indexEl) indexEl.textContent = '索引：未连接';
  }
  status.title = daemon.error || '';
}

export function setModelStatus(config) {
  const activeAgent = config && config.activeAgent;
  if (activeAgent && activeAgent.id) {
    const model = activeAgent.model || (activeAgent.runtime && activeAgent.runtime.model) || '默认模型';
    el('statusModel').textContent = `智能体：${activeAgent.name} · ${model}`;
    el('statusModel').title = activeAgent.command || '';
    return;
  }
  const configured = config && config.model && config.model.baseUrl && config.model.model && config.model.hasKey;
  el('statusModel').textContent = configured ? `模型：${config.model.model}` : '模型：未配置';
  el('statusModel').title = '';
}

export function setActiveNav(route) {
  document.querySelectorAll('.nav-item').forEach((item) => {
    item.classList.toggle('active', item.dataset.route === route);
  });
}

export function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
}

export function setAppVersion(version) {
  el('appVersion').textContent = `v${version || '—'}`;
}

export function setNavCount(count) {
  const elCount = el('navTraceCount');
  if (count == null) {
    elCount.hidden = true;
  } else {
    elCount.hidden = false;
    elCount.textContent = String(count);
  }
}

export function renderUserError(target, message) {
  if (!target) return;
  target.innerHTML = `<div class="empty-state"><div class="empty-mark">!</div><h2>出了点问题</h2><p>${esc(message)}</p></div>`;
}
