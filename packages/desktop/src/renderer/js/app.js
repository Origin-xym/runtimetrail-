import { bridge, hasBridge } from './bridge.js';
import { state, setState } from './state.js';
import { currentRoute, navigate } from './router.js';
import {
  setActiveNav, setProject, setDaemon, setModelStatus, applyTheme,
  setAppVersion, setTopbar
} from './shell.js';
import { initActions, refreshDaemon, openProjectFlow } from './actions.js';
import { renderProjectPage } from './pages/project.js';
import { renderTracesPage } from './pages/traces.js';
import { renderAgentsPage } from './pages/agents.js';
import { renderSetupPage } from './pages/setup.js';
import { renderSettingsPage } from './pages/settings.js';
import { toast } from './utils.js';

const pageContainer = document.getElementById('pageContainer');
let cleanup = null;
let renderToken = 0;

const RENDERERS = {
  project: renderProjectPage,
  traces: renderTracesPage,
  agents: renderAgentsPage,
  setup: renderSetupPage,
  settings: renderSettingsPage
};

async function renderRoute() {
  const token = ++renderToken;
  if (cleanup) {
    try { cleanup(); } catch { /* ignore */ }
    cleanup = null;
  }
  const route = currentRoute();
  state.route = route;
  setActiveNav(route);
  try {
    const result = await RENDERERS[route](pageContainer);
    if (token !== renderToken) {
      if (typeof result === 'function') {
        try { result(); } catch { /* ignore */ }
      }
      return;
    }
    cleanup = typeof result === 'function' ? result : null;
  } catch (err) {
    console.error(err);
    if (token !== renderToken) return;
    setTopbar('出了点问题', String(err.message || err), '<button class="btn small" id="errorBack">回到项目阅读</button>');
    document.getElementById('errorBack')?.addEventListener('click', () => navigate('project'));
    pageContainer.innerHTML = `<div class="empty-state">
      <div class="empty-mark">!</div>
      <h2>页面加载失败</h2>
      <p>${String(err.message || err).replace(/</g, '&lt;')}</p>
      <div class="empty-actions"><button class="btn" id="errorReload">重新加载</button></div>
    </div>`;
    document.getElementById('errorReload')?.addEventListener('click', () => renderRoute());
  }
}

function bindShell() {
  document.querySelectorAll('.nav-item').forEach((item) => {
    item.addEventListener('click', () => navigate(item.dataset.route));
  });
  document.getElementById('sidebarOpenProject').addEventListener('click', openProjectFlow);
  document.getElementById('statusDaemon').addEventListener('click', () => navigate('setup'));
  document.getElementById('statusModel').addEventListener('click', () => navigate('settings'));
  window.addEventListener('hashchange', () => renderRoute());
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    if (reason && reason.message) console.warn('[xunji] unhandled rejection:', reason.message);
  });
}

async function boot() {
  if (!hasBridge()) {
    document.body.innerHTML = '<div class="empty-state"><div class="empty-mark">!</div><h2>请从 Electron 客户端启动</h2><p>预加载脚本没有加载，页面无法访问本机文件和守护进程。</p></div>';
    return;
  }
  bindShell();
  initActions();
  try {
    const [config, paths] = await Promise.all([bridge().getConfig(), bridge().getPaths().catch(() => null)]);
    setState({ config, paths, ready: true });
    applyTheme(config.theme);
    setModelStatus(config);
    setAppVersion(config.appVersion);
    setProject(null);
    if (state.project) setProject(state.project);
  } catch (err) {
    toast(`读取配置失败：${err.message || err}`, 'err', 6000);
  }

  refreshDaemon().catch(() => {});
  await renderRoute();

  setInterval(() => {
    refreshDaemon().catch(() => {});
  }, 8000);
}

boot();
