import { bridge, hasBridge } from '../bridge.js';
import { state, setState, projectRoot, daemonUrl } from '../state.js';
import { navigate } from '../router.js';
import { refreshDaemon, startDaemon, stopDaemon, syncWorkspace } from '../actions.js';
import { setTopbar } from '../shell.js';
import { esc, copyText, toast } from '../utils.js';

let logCleanup = null;

function codeBlock(id, text) {
  return `<div class="code-block"><button class="copy-btn" data-copy="${id}">复制</button><span id="${id}">${esc(text)}</span></div>`;
}

function frontendPath() {
  const frontend = state.project && state.project.frontend;
  if (frontend && frontend.root) return frontend.root;
  return state.project && state.project.root ? state.project.root : '<前端项目目录>';
}

function agentCommand(paths) {
  const port = (state.config && state.config.daemonPort) || 9527;
  const agentJar = paths.agentJar || '<xunji-agent.jar>';
  const backend = state.project && state.project.backend;
  const scope = (backend && backend.scope) || 'com.yourpackage';
  const appJar = (backend && backend.jar) || 'target/your-app.jar';
  return `java "-javaagent:${agentJar}=scope=${scope},daemon=http://127.0.0.1:${port},sqlParams=on" -jar "${appJar}"`;
}

function browserCommand(paths) {
  const port = (state.config && state.config.daemonPort) || 9527;
  const frontend = frontendPath();
  const launcher = paths.probeLauncher || '<xunji/packages/probe-web/dev-with-probe.mjs>';
  return `$env:XUNJI_PORT="5174"\n$env:XUNJI_PROXY_TARGET="http://127.0.0.1:8081"\n$env:XUNJI_DAEMON="http://127.0.0.1:${port}"\nnode "${launcher}" "${frontend}"`;
}

function daemonCommand(paths) {
  const port = (state.config && state.config.daemonPort) || 9527;
  const workspace = projectRoot() || '<项目目录>';
  const cli = paths.daemonCli || '<xunji/packages/daemon/dist/cli.js>';
  return `node "${cli}" --port ${port} --workspace "${workspace}"`;
}

function statusHtml(daemon) {
  if (!daemon) return '<span class="dot dot-idle"></span> 检查中…';
  if (daemon.connected) return '<span class="dot dot-ok"></span> 在线';
  return '<span class="dot dot-err"></span> 未连接';
}

function probesHtml(daemon) {
  const probes = daemon && daemon.status && daemon.status.probes ? daemon.status.probes : [];
  if (!probes.length) return '<span class="faint small">还没有探针上报。启动前端或后端后，这里会出现 js-* / jvm-* 实例。</span>';
  return probes.map((p) => {
    const info = p.probe || p;
    const id = info.id || info.probeId || info.kind || 'probe';
    const kind = info.kind || (String(id).startsWith('js') ? 'browser' : 'jvm');
    const last = p.lastSeen ? new Date(p.lastSeen).toLocaleTimeString('zh-CN', { hour12: false }) : '';
    return `<span class="badge ${kind === 'jvm' ? 'blue' : 'accent'}" title="${esc(id)}">${esc(kind)} · ${esc(id)}${last ? ` · ${esc(last)}` : ''}</span>`;
  }).join(' ');
}

async function loadStatus() {
  const daemon = await refreshDaemon();
  const statusEl = document.getElementById('setupDaemonStatus');
  const detailEl = document.getElementById('setupDaemonDetail');
  const probeEl = document.getElementById('setupProbes');
  const startBtn = document.getElementById('setupStart');
  const stopBtn = document.getElementById('setupStop');
  if (statusEl) statusEl.innerHTML = statusHtml(daemon);
  if (detailEl) {
    if (daemon && daemon.connected) {
      const s = daemon.status || {};
      detailEl.textContent = `${daemon.url} · PID ${s.pid || '—'} · 轨迹 ${s.traceCount || 0} 条 · 事件 ${s.eventCount || 0} 条 · 索引 ${s.index ? `${s.index.files || 0} 文件` : '未建'}`;
    } else {
      detailEl.textContent = daemon && daemon.error ? daemon.error : '尚未连接';
    }
  }
  if (probeEl) probeEl.innerHTML = probesHtml(daemon);
  if (startBtn) startBtn.disabled = Boolean(daemon && daemon.connected);
  if (stopBtn) stopBtn.disabled = !(daemon && daemon.managed);
  const workspaceEl = document.getElementById('setupWorkspace');
  if (workspaceEl) workspaceEl.textContent = projectRoot() || '尚未打开项目';
  return daemon;
}

async function refreshLogs() {
  const logEl = document.getElementById('daemonLog');
  if (!logEl) return;
  try {
    const logs = await bridge().daemonLogs();
    logEl.textContent = (logs && logs.length ? logs.join('\n') : '（暂无客户端托管的守护进程日志）');
    logEl.scrollTop = logEl.scrollHeight;
  } catch {
    logEl.textContent = '（读取日志失败）';
  }
}

export async function renderSetupPage(container) {
  if (logCleanup) { logCleanup(); logCleanup = null; }
  setTopbar('接入向导', '先把轨迹跑起来，再决定要不要改项目脚本', '<button class="btn small" id="setupCheck">重新检查</button>');
  let paths = state.paths;
  if (!paths && hasBridge()) {
    try {
      paths = await bridge().getPaths();
      setState({ paths });
    } catch {
      paths = {};
    }
  }
  paths = paths || {};
  const daemon = await refreshDaemon();
  const frontend = state.project && state.project.frontend;
  const frontendLabel = frontend
    ? (frontend.rel === '.' ? '项目根目录' : frontend.rel)
    : '';
  const frontendHint = frontend
    ? `已自动识别前端目录：${frontendLabel}。如果不对，直接改命令末尾的路径。`
    : '没有自动识别到 Vite 前端目录；请把命令末尾的路径换成本机前端目录。';
  const backend = state.project && state.project.backend;
  const backendHint = backend
    ? `已自动识别后端：${backend.rel === '.' ? '项目根目录' : backend.rel}${backend.scope ? ` · scope ${backend.scope}` : ''}。`
    : '没有自动识别到 Maven / Gradle 后端；请把 scope 和 -jar 后面的路径换成实际值。';

  container.innerHTML = `<div class="setup-page">
    <div class="setup-grid">
      <section class="panel setup-card">
        <div class="panel-head"><h2>① 启动守护进程</h2><span class="badge" id="setupDaemonStatus">检查中…</span></div>
        <div class="panel-body">
          <div class="step-title"><span class="step-no">1</span><span>客户端可以代管，也可以手动启动</span></div>
          <div class="faint small" id="setupDaemonDetail" style="line-height:1.7;margin-bottom:10px"></div>
          <div class="row" style="flex-wrap:wrap">
            <button class="btn primary small" id="setupStart">启动守护进程</button>
            <button class="btn small danger" id="setupStop">停止客户端托管的进程</button>
            <button class="btn small ghost" id="setupSync">把当前项目设为工作区</button>
          </div>
          <div class="setup-note">当前项目：<span class="mono" id="setupWorkspace">${esc(projectRoot() || '尚未打开项目')}</span></div>
          <div class="setup-note">手动启动命令（不想让客户端代管时）：</div>
          ${codeBlock('cmdDaemon', daemonCommand(paths))}
          <div class="setup-note">守护进程默认端口 ${(state.config && state.config.daemonPort) || 9527}，可在设置里修改。</div>
        </div>
      </section>

      <section class="panel setup-card">
        <div class="panel-head"><h2>② 浏览器探针</h2><span class="badge blue">Vite / 前端</span></div>
        <div class="panel-body">
          <div class="step-title"><span class="step-no">2</span><span>不改项目启动脚本，用启动器注入</span></div>
          <p class="faint small" style="line-height:1.7;margin:0 0 9px">在项目目录外新开一个 PowerShell。${esc(frontendHint)}启动器会把探针注入页面，并代理到你的后端。</p>
          ${codeBlock('cmdBrowser', browserCommand(paths))}
          <div class="setup-note">前端目录：<span class="mono">${esc(frontendPath())}</span>${frontend ? '' : '（未自动识别，请手改）'}</div>
          <div class="setup-note">如果前端不是 Vite，或你不想用启动器，也可以把守护进程下发的 <span class="mono">&lt;script src="${esc(daemonUrl())}/v1/probe.js"&gt;&lt;/script&gt;</span> 手动加到 HTML 的 <span class="mono">&lt;head&gt;</span> 里；这是需要你确认的项目改动。</div>
        </div>
      </section>

      <section class="panel setup-card">
        <div class="panel-head"><h2>③ Java Agent</h2><span class="badge">Spring / MyBatis</span></div>
        <div class="panel-body">
          <div class="step-title"><span class="step-no">3</span><span>给后端 JVM 挂 Agent</span></div>
          <p class="faint small" style="line-height:1.7;margin:0 0 9px">${esc(backendHint)}如果不需要 SQL 参数，把 <span class="mono">sqlParams=on</span> 去掉。</p>
          ${codeBlock('cmdAgent', agentCommand(paths))}
          <div class="setup-note">后端 JAR：<span class="mono">${esc((backend && backend.jar) || 'target/your-app.jar')}</span>${backend ? '（已自动识别）' : '（未自动识别，请手改）'}</div>
          <div class="setup-note">Agent jar：<span class="mono">${esc(paths.agentJar || '未找到')}</span><br>注意：<span class="mono">-javaagent</span> 参数里不要放中文配置；如果路径含中文导致 JVM 报错，把 jar 复制到纯英文目录再引用。</div>
        </div>
      </section>

      <section class="panel setup-card">
        <div class="panel-head"><h2>④ 验证接入</h2><span class="badge">看证据</span></div>
        <div class="panel-body">
          <div class="step-title"><span class="step-no">4</span><span>看到 js-* 和 jvm-* 才算真的接上</span></div>
          <div class="faint small" style="margin-bottom:8px">当前探针：</div>
          <div id="setupProbes" style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:11px"></div>
          <div class="setup-note">客户端 v${esc((state.config && state.config.appVersion) || '—')}；下方是守护进程日志，首行版本为守护进程版本。</div>
          <div class="row">
            <button class="btn small" id="setupGoTraces">打开运行轨迹</button>
            <button class="btn small ghost" id="setupRefreshLogs">刷新日志</button>
          </div>
          <div class="setup-note">demo 轨迹只能证明守护进程活着；真实轨迹需要页面注入探针、Java 启动日志出现 <span class="mono">[xunji] agent loaded</span>。如果只有旧工程的探针，事件不会进这里。</div>
          <div class="log-box" id="daemonLog" style="margin-top:10px">（暂无日志）</div>
        </div>
      </section>
    </div>
  </div>`;

  document.getElementById('setupCheck').addEventListener('click', loadStatus);
  document.getElementById('setupStart').addEventListener('click', async () => {
    const result = await startDaemon();
    if (result) await loadStatus();
  });
  document.getElementById('setupStop').addEventListener('click', async () => {
    await stopDaemon();
    await loadStatus();
  });
  document.getElementById('setupSync').addEventListener('click', async () => {
    if (!projectRoot()) return toast('请先在「项目阅读」打开项目', 'warn');
    try {
      const result = await syncWorkspace();
      if (result) toast('已同步工作区，索引正在重建', 'ok');
      else toast('守护进程未连接', 'warn');
      await loadStatus();
    } catch (err) {
      toast(`同步失败：${err.message || err}`, 'err');
    }
  });
  document.getElementById('setupGoTraces').addEventListener('click', () => navigate('traces'));
  document.getElementById('setupRefreshLogs').addEventListener('click', refreshLogs);
  container.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', () => {
      const el = document.getElementById(button.dataset.copy);
      if (el) copyText(el.textContent, '命令已复制');
    });
  });

  if (hasBridge()) {
    logCleanup = bridge().onDaemonLog((logs) => {
      const logEl = document.getElementById('daemonLog');
      if (logEl) {
        logEl.textContent = logs && logs.length ? logs.join('\n') : '（暂无日志）';
        logEl.scrollTop = logEl.scrollHeight;
      }
    });
  }
  await loadStatus();
  await refreshLogs();

  return () => {
    if (logCleanup) { logCleanup(); logCleanup = null; }
  };
}
