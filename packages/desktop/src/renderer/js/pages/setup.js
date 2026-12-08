import { bridge, hasBridge } from '../bridge.js';
import { state, setState, projectRoot, daemonUrl } from '../state.js';
import { navigate } from '../router.js';
import { refreshDaemon, startDaemon, stopDaemon, syncWorkspace, startIntegration } from '../actions.js';
import { setTopbar } from '../shell.js';
import { esc, copyText, toast } from '../utils.js';

let logCleanup = null;
let autoCleanup = null;
let autoFrontendUrl = '';

function codeBlock(id, text) {
  return `<div class="code-block"><button class="copy-btn" data-copy="${id}">复制</button><span id="${id}">${esc(text)}</span></div>`;
}

function autoPanelHtml() {
  return `<section class="panel setup-auto">
    <div class="panel-head"><h2>自动接入</h2><span class="badge" id="autoStatusBadge">未开始</span></div>
    <div class="panel-body">
      <p class="faint small" style="line-height:1.7;margin:0 0 10px">打开项目后先扫描语言成分，再自动启动守护进程、带探针的 Vite，以及 Node / Python / Go / Rust / C 中能自动接管的探针；Java 后端未运行时会自动启动，附加 Agent、端口就绪后打开前端。整个过程不需要逐条复制命令。</p>
      <div class="auto-langs" id="autoLangs"></div>
      <div class="auto-steps" id="autoSteps"></div>
      <div class="row" style="flex-wrap:wrap">
        <button class="btn primary small" id="autoStart">开始自动接入</button>
        <button class="btn small danger" id="autoStop">停止自动接入</button>
        <button class="btn small" id="autoInstall" style="display:none">安装依赖并启动</button>
        <button class="btn small ghost" id="autoOpen" style="display:none">打开前端页面</button>
        <button class="btn small ghost" id="autoScan">重新扫描后端</button>
      </div>
      <div class="setup-note" id="autoHint">自动接入会在打开项目时启动；也可以在这里手动重新开始。</div>
      <div class="log-box auto-log" id="autoLog">（暂无自动接入日志）</div>
    </div>
  </section>`;
}

function autoStepClass(status) {
  if (status === 'ok') return 'ok';
  if (status === 'error') return 'err';
  if (status === 'warn' || status === 'waiting') return 'warn';
  if (status === 'running' || status === 'starting') return 'running';
  return '';
}

function langStatusMeta(item) {
  const status = item.status || (item.auto ? 'pending' : 'manual');
  const map = {
    running: ['running', '运行中', 'dot-ok'],
    starting: ['running', '启动中', 'dot-idle'],
    pending: ['', '等待', 'dot-idle'],
    done: ['ok', '已运行', 'dot-ok'],
    error: ['err', '失败', 'dot-err'],
    manual: ['warn', '需手动', 'dot-idle'],
    stopped: ['', '已停止', 'dot-idle'],
    agent: ['ok', 'Agent 接入', 'dot-ok']
  };
  const meta = map[status] || ['', status, 'dot-idle'];
  return { status, cls: meta[0], label: meta[1], dot: meta[2] };
}

function renderLanguageList(snapshot) {
  const el = document.getElementById('autoLangs');
  if (!el) return;
  const fromSnapshot = snapshot && Array.isArray(snapshot.languages) && snapshot.languages.length
    ? snapshot.languages
    : null;
  const list = fromSnapshot || (state.project && state.project.languages) || [];
  if (!list.length) {
    el.innerHTML = '<p class="faint small" style="margin:0 0 4px">选中项目后会自动扫描语言成分。</p>';
    return;
  }
  el.innerHTML = list.map((item) => {
    const backendStatus = snapshot && snapshot.backend && snapshot.backend.status;
    let meta;
    if (item.id === 'java' && backendStatus !== 'attached') {
      const map = {
        starting: ['pending', '', '启动中', 'dot-idle'],
        error: ['pending', 'err', '启动失败', 'dot-err'],
        warn: ['pending', 'warn', '启动超时', 'dot-idle']
      };
      const entry = map[backendStatus] || ['pending', '', '等待后端', 'dot-idle'];
      meta = { status: entry[0], cls: entry[1], label: entry[2], dot: entry[3] };
    } else {
      meta = langStatusMeta(item);
    }
    const entry = item.entry && item.entry.label ? item.entry.label : '未找到可运行入口';
    const canRetry = item.auto && ['error', 'stopped', 'done'].includes(meta.status);
    const canStop = meta.status === 'running' || meta.status === 'starting';
    return `<div class="lang-item ${meta.cls}">
      <div class="lang-main">
        <span class="badge accent">${esc(item.label)}</span>
        <span class="lang-meta">${item.files || 0} 个文件 · ${esc(item.role || '')}</span>
      </div>
      <div class="lang-side">
        <span class="dot ${meta.dot}"></span><span>${esc(meta.label)}</span>
        ${canRetry ? `<button class="btn tiny" data-lang-run="${esc(item.id)}">重试</button>` : ''}
        ${canStop ? `<button class="btn tiny ghost" data-lang-stop="${esc(item.id)}">停止</button>` : ''}
      </div>
      <div class="lang-entry mono" title="${esc(entry)}">${esc(entry)}</div>
      ${item.auto ? '' : `<div class="lang-reason">${esc(item.reason || '需要手动接入')}</div>`}
    </div>`;
  }).join('');
}

function renderAutoState(snapshot) {
  const it = snapshot || {};
  const badge = document.getElementById('autoStatusBadge');
  const stepsEl = document.getElementById('autoSteps');
  const logEl = document.getElementById('autoLog');
  const hintEl = document.getElementById('autoHint');
  const startBtn = document.getElementById('autoStart');
  const stopBtn = document.getElementById('autoStop');
  const installBtn = document.getElementById('autoInstall');
  const openBtn = document.getElementById('autoOpen');
  if (!badge || !stepsEl) return;

  renderLanguageList(it);

  const labels = {
    idle: '未开始', starting: '启动中', running: '运行中',
    stopped: '已停止', error: '失败'
  };
  const badgeClass = it.status === 'error' ? 'err' : (it.active ? 'accent' : (it.status === 'stopped' ? 'warn' : ''));
  badge.className = `badge ${badgeClass}`.trim();
  badge.textContent = labels[it.status] || it.status || '未开始';

  const langSteps = (it.languages || [])
    .filter((item) => item.id !== 'java' && item.auto)
    .map((item) => [`lang:${item.id}`, `${item.label} 探针`]);
  const defs = [
    ['daemon', '守护进程'],
    ['frontend', '浏览器探针'],
    ['backend', 'Java Agent'],
    ...langSteps
  ];
  stepsEl.innerHTML = defs.map(([key, label]) => {
    const step = (it.steps && it.steps[key]) || { status: 'pending', text: '等待' };
    const cls = autoStepClass(step.status);
    return `<div class="auto-step ${cls}">
      <div class="auto-step-head"><span>${esc(label)}</span><span class="dot ${step.status === 'ok' ? 'dot-ok' : step.status === 'error' ? 'dot-err' : 'dot-idle'}"></span></div>
      <p>${esc(step.text || '等待')}</p>
    </div>`;
  }).join('');

  autoFrontendUrl = (it.frontend && it.frontend.url) || '';
  if (logEl) {
    logEl.textContent = it.logs && it.logs.length ? it.logs.join('\n') : '（暂无自动接入日志）';
    logEl.scrollTop = logEl.scrollHeight;
  }
  if (startBtn) startBtn.disabled = Boolean(it.active);
  if (stopBtn) stopBtn.disabled = !it.active;
  if (installBtn) {
    installBtn.style.display = it.frontend && it.frontend.status === 'needs-install' ? '' : 'none';
    installBtn.disabled = Boolean(it.active && it.frontend && it.frontend.status === 'starting');
  }
  if (openBtn) openBtn.style.display = autoFrontendUrl ? '' : 'none';

  if (hintEl) {
    const frontend = it.frontend || {};
    const backend = it.backend || {};
    const langs = it.languages || [];
    const failedLangs = langs.filter((item) => item.status === 'error');
    const runningLangs = langs.filter((item) => item.status === 'running');
    const autoLangs = langs.filter((item) => item.auto && item.id !== 'java');
    if (failedLangs.length) {
      hintEl.textContent = `${failedLangs.map((item) => item.label).join('、')} 探针启动失败：${failedLangs[0].message || '查看日志'}。修复依赖或入口后可点「重试」。`;
    } else if (frontend.status === 'needs-install') {
      hintEl.textContent = `前端目录：${frontend.root || '未识别'}。依赖未安装，点「安装依赖并启动」即可，不会修改 lockfile。`;
    } else if (backend.status === 'attached') {
      hintEl.textContent = `后端 Agent 已附加${backend.pid ? `（PID ${backend.pid}）` : ''}。触发一次页面操作或请求，就能看到 jvm-* 轨迹。`;
    } else if (it.active && backend.status === 'starting') {
      hintEl.textContent = `后端未运行，正在自动启动（${backend.message || 'java -jar'}）。首次启动约 20–40 秒，端口就绪后会自动打开前端页面。`;
    } else if (backend.status === 'error') {
      hintEl.textContent = `后端自动启动失败：${backend.message || '查看日志'}。可在下方复制命令手动启动，循迹会继续每 5 秒扫描并附加。`;
    } else if (it.active && backend.status === 'waiting') {
      hintEl.textContent = '正在等待后端 JVM。若端口已监听会直接附加；否则循迹会用 jar / mvnw / gradlew 自动拉起后端，检测到后自动附加 Agent 并打开前端。';
    } else if (frontend.status === 'running') {
      hintEl.textContent = `前端探针已启动：${autoFrontendUrl}。页面里的请求会自动带上 trace id。`;
    } else if (runningLangs.length) {
      hintEl.textContent = `已自动启动 ${runningLangs.map((item) => item.label).join(' / ')} 探针。操作项目里的功能，就会产生对应语言的轨迹。`;
    } else if (langs.some((item) => item.status === 'done')) {
      const done = langs.filter((item) => item.status === 'done').map((item) => item.label).join(' / ');
      hintEl.textContent = `已完成 ${done} 探针的自动运行，轨迹已生成；常驻服务会保持「运行中」。`;
    } else if (langs.length) {
      const manual = langs.filter((item) => !item.auto && item.id !== 'java');
      hintEl.textContent = manual.length
        ? `检测到 ${langs.map((item) => item.label).join(' / ')}；可自动接入 ${autoLangs.length} 个，${manual.map((item) => item.label).join('、')} 需要手动处理（原因见上方）。`
        : `检测到 ${langs.map((item) => item.label).join(' / ')}，打开项目后会自动接入。`;
    } else {
      hintEl.textContent = '打开项目后自动扫描语言成分并接入；也可以在这里手动重新开始。';
    }
  }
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

function pythonCommand(paths) {
  const probeDir = paths.pyProbe || '<xunji/packages/py-probe>';
  const root = projectRoot() || '<项目目录>';
  return [
    `$env:PYTHONPATH = "${probeDir}"`,
    `$env:XUNJI_PY_ENABLE = "1"`,
    `$env:XUNJI_PY_ROOTS = "${root}"`,
    `$env:XUNJI_PY_ENTRY = "CollectorScheduler#run_once"`,
    `python your_entry.py`
  ].join('\n');
}

function otherLangsCommand(paths) {
  const root = projectRoot() || '<项目目录>';
  const node = paths.nodeProbe || '<xunji/packages/node-probe>';
  const go = paths.goProbe || '<xunji/packages/go-probe>';
  const rust = paths.rustProbe || '<xunji/packages/rust-probe>';
  const native = paths.nativeProbe || '<xunji/packages/native-probe>';
  return [
    '# Node.js（预加载，不改业务代码）',
    `$env:NODE_OPTIONS = '--require "${node}\\register.cjs"'`,
    `$env:XUNJI_NODE_ROOTS = "${root}"; $env:XUNJI_NODE_ENTRY = "main"; node app.js`,
    '',
    '# Go（先自动插桩，再运行）',
    `go mod edit -replace=xunji-probe="${go}"`,
    'go run xunji-probe/cmd/xunji-instrument -dir . -probe xunji-probe/xunji',
    `$env:XUNJI_GO_ENTRY = "summarize"; go run .`,
    '',
    '# Rust（属性宏，见 ' + rust + '）',
    '# #[xunji_probe::trace] fn summarize(..)',
    `$env:XUNJI_RUST_ENTRY = "list"; cargo run`,
    '',
    '# C / C++（头文件宏，见 ' + native + '）',
    '# XUNJI_BEGIN(); ... XUNJI_END();  或 C++ 用 XUNJI_TRACE();',
    `$env:XUNJI_NATIVE_ENTRY = "summarize"`,
    'gcc main.c xunji_probe.c -lws2_32 -o app.exe && app.exe'
  ].join('\n');
}

function statusHtml(daemon) {
  if (!daemon) return '<span class="dot dot-idle"></span> 检查中…';
  if (daemon.connected) return '<span class="dot dot-ok"></span> 在线';
  return '<span class="dot dot-err"></span> 未连接';
}

function probesHtml(daemon) {
  const probes = daemon && daemon.status && daemon.status.probes ? daemon.status.probes : [];
  if (!probes.length) return '<span class="faint small">还没有探针上报。启动前端、后端或 Python 进程后，这里会出现 js-* / jvm-* / py-*。</span>';
  return probes.map((p) => {
    const info = p.probe || p;
    const id = info.id || info.probeId || info.kind || 'probe';
    const lang = info.lang || (String(id).startsWith('py') ? 'python' : String(id).startsWith('js') ? 'js' : String(id).startsWith('node') ? 'node' : String(id).startsWith('go') ? 'go' : String(id).startsWith('rs') ? 'rust' : String(id).startsWith('c-') ? 'c' : 'java');
    const color = lang === 'java' ? 'blue' : lang === 'js' ? 'blue' : 'accent';
    const last = p.lastSeen ? new Date(p.lastSeen).toLocaleTimeString('zh-CN', { hour12: false }) : '';
    return `<span class="badge ${color}" title="${esc(id)}">${esc(lang)} · ${esc(id)}${last ? ` · ${esc(last)}` : ''}</span>`;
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
  if (hasBridge()) {
    try { renderAutoState(await bridge().integrationStatus()); } catch { /* ignore */ }
  }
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
  if (autoCleanup) { autoCleanup(); autoCleanup = null; }
  setTopbar('接入向导', '打开项目后自动扫描语言成分、启动探针与 Java 后端，连上 Agent 后打开前端', '<button class="btn small" id="setupCheck">重新检查</button>');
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
  let initialIntegration = null;
  if (hasBridge()) {
    try { initialIntegration = await bridge().integrationStatus(); } catch { /* ignore */ }
  }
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
    ${autoPanelHtml()}
    <details class="setup-manual">
      <summary>高级：手动命令（排障用）</summary>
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
        <div class="panel-head"><h2>④ Python 探针</h2><span class="badge accent">Python 3.12+</span></div>
        <div class="panel-body">
          <div class="step-title"><span class="step-no">4</span><span>用 PYTHONPATH 冷启动注入，不改业务代码</span></div>
          <p class="faint small" style="line-height:1.7;margin:0 0 9px">只采集 <span class="mono">XUNJI_PY_ROOTS</span> 内的函数，标准库和 site-packages 自动跳过。环境变量必须在 Python 进程启动前设置；已在运行的进程要重启才会加载。</p>
          ${codeBlock('cmdPython', pythonCommand(paths))}
          <div class="setup-note">探针目录：<span class="mono">${esc(paths.pyProbe || '未找到')}</span></div>
          <div class="setup-note">常驻服务建议把 <span class="mono">XUNJI_PY_ENTRY</span> 设为业务轮次入口（如 <span class="mono">CollectorScheduler#run_once</span>）：每轮切成一条独立轨迹，启动阶段不进轨迹。</div>
        </div>
      </section>

      <section class="panel setup-card">
        <div class="panel-head"><h2>⑤ Node / Go / Rust / C</h2><span class="badge accent">四种接入</span></div>
        <div class="panel-body">
          <div class="step-title"><span class="step-no">5</span><span>Node 预加载 · Go 自动插桩 · Rust 属性宏 · C 头文件宏</span></div>
          <p class="faint small" style="line-height:1.7;margin:0 0 9px">这四种语言现在默认由「自动接入」直接启动，选中项目后会自动判断语言成分并接入，不需要手工执行下面的命令；只有排障或不想让客户端代管时才用。Node 与 Python 一样冷启动注入；Go / Rust / C 编译成原生码，没有运行时注入，分别用插桩工具、属性宏和函数宏，自动接入会在临时副本里完成，不改你的源码。四者的符号规则都是「文件/包 + # + 函数名」。</p>
          ${codeBlock('cmdOther', otherLangsCommand(paths))}
          <div class="setup-note">探针目录：Node <span class="mono">${esc(paths.nodeProbe || '未找到')}</span>；Go <span class="mono">${esc(paths.goProbe || '未找到')}</span>；Rust <span class="mono">${esc(paths.rustProbe || '未找到')}</span>；C <span class="mono">${esc(paths.nativeProbe || '未找到')}</span>。</div>
        </div>
      </section>

      <section class="panel setup-card">
        <div class="panel-head"><h2>⑥ 验证接入</h2><span class="badge">看证据</span></div>
        <div class="panel-body">
          <div class="step-title"><span class="step-no">6</span><span>看到 js-* / jvm-* / py-* / node-* / go-* / rs-* / c-* 才算真的接上</span></div>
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
    </details>
  </div>`;

  document.getElementById('setupCheck').addEventListener('click', loadStatus);
  document.getElementById('autoStart').addEventListener('click', async () => {
    if (!projectRoot()) return toast('请先在「项目阅读」打开项目', 'warn');
    const result = await startIntegration();
    if (result) await loadStatus();
  });
  document.getElementById('autoStop').addEventListener('click', async () => {
    if (!hasBridge()) return;
    try {
      await bridge().integrationStop();
      await loadStatus();
      toast('自动接入已停止', 'ok');
    } catch (err) {
      toast(`停止失败：${err.message || err}`, 'err');
    }
  });
  document.getElementById('autoInstall').addEventListener('click', async () => {
    if (!hasBridge()) return;
    try {
      await bridge().integrationInstallFrontend();
      await loadStatus();
    } catch (err) {
      toast(`安装失败：${err.message || err}`, 'err', 6000);
    }
  });
  document.getElementById('autoOpen').addEventListener('click', () => {
    if (autoFrontendUrl) bridge().openExternal(autoFrontendUrl);
  });
  document.getElementById('autoScan').addEventListener('click', async () => {
    if (!hasBridge()) return;
    if (!state.project || !state.project.backend) return toast('当前项目没有识别到 Java 后端', 'warn');
    try {
      await bridge().integrationScanBackend();
      await loadStatus();
      toast('已重新扫描后端', 'ok');
    } catch (err) {
      toast(`扫描失败：${err.message || err}`, 'err');
    }
  });
  const langEl = document.getElementById('autoLangs');
  if (langEl) {
    langEl.addEventListener('click', async (event) => {
      const runBtn = event.target.closest('[data-lang-run]');
      const stopBtn = event.target.closest('[data-lang-stop]');
      if ((!runBtn && !stopBtn) || !hasBridge()) return;
      const id = (runBtn || stopBtn).dataset.langRun || (runBtn || stopBtn).dataset.langStop;
      try {
        if (runBtn) {
          await bridge().integrationLangStart(id);
          toast('已重新启动语言探针', 'ok');
        } else {
          await bridge().integrationLangStop(id);
          toast('已停止语言探针', 'ok');
        }
        await loadStatus();
      } catch (err) {
        toast(`操作失败：${err.message || err}`, 'err');
      }
    });
  }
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
    autoCleanup = bridge().onIntegrationEvent((snapshot) => {
      setState({ integration: snapshot });
      renderAutoState(snapshot);
    });
  }
  renderAutoState(initialIntegration);
  await loadStatus();
  await refreshLogs();

  return () => {
    if (logCleanup) { logCleanup(); logCleanup = null; }
    if (autoCleanup) { autoCleanup(); autoCleanup = null; }
  };
}
