import { state, setState, daemonUrl } from '../state.js';
import { navigate } from '../router.js';
import { refreshDaemon, exportTrace, openFile } from '../actions.js';
import { setTopbar, setNavCount } from '../shell.js';
import { esc, formatMs, timeAgo, toast, shortPath, copyText } from '../utils.js';

let pollTimer = 0;
let detailToken = 0;
let cleanupFns = [];
let loading = false;

async function fetchJson(path, options = {}, timeout = 6000) {
  const res = await fetch(`${daemonUrl()}${path}`, {
    ...options,
    signal: AbortSignal.timeout(timeout)
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${text ? `：${text.slice(0, 240)}` : ''}`);
  }
  return res.json();
}

function traceStatusDot(status) {
  if (status === 'error') return '<span class="dot dot-err"></span>';
  if (status === 'warn') return '<span class="dot" style="background:var(--warning)"></span>';
  return '<span class="dot dot-ok"></span>';
}

function nodeTypeLabel(type) {
  return ({ op: '操作', http: 'HTTP', entry: '入口', call: '调用', db: 'SQL' })[type] || type || '节点';
}

function traceListHtml(traces) {
  const query = String(state.traceQuery || '').trim().toLowerCase();
  const filtered = traces.filter((t) => {
    if (!query) return true;
    return `${t.title} ${t.page || ''} ${t.url || ''} ${(t.probes || []).join(' ')}`.toLowerCase().includes(query);
  });
  if (!filtered.length) {
    const hidden = state.tracesHidden || 0;
    if (!traces.length && hidden > 0 && !state.traceShowAll) {
      return `<div class="detail-empty">已过滤 ${hidden} 条输入 / 后台定时任务轨迹，只保留有实际请求或后端调用的功能轨迹。<br><br><button class="btn small ghost" id="traceShowAllEmpty">显示全部</button></div>`;
    }
    return `<div class="detail-empty">${traces.length ? '没有匹配的轨迹' : '还没有轨迹。接上探针后，在页面或接口上操作一下就会出现在这里。'}</div>`;
  }
  return filtered.map((t) => `<button class="trace-card ${state.selectedTraceId === t.id ? 'active' : ''}" data-trace="${esc(t.id)}">
    <div class="title">${traceStatusDot(t.status)} ${esc(t.title || '(未命名操作)')}</div>
    <div class="meta">
      <span>${esc(formatMs(t.durationMs))}</span>
      <span>${t.stepCount || 0} 步</span>
      ${t.errorCount ? `<span style="color:var(--danger)">${t.errorCount} 错误</span>` : ''}
      <span>${esc(timeAgo(t.startedAt))}</span>
    </div>
  </button>`).join('');
}

function traceTreeHtml(nodes, depth = 0, prefix = '') {
  if (!nodes || !nodes.length) return '';
  return nodes.map((node, index) => {
    const path = prefix ? `${prefix}-${index}` : String(index);
    const collapsed = state.collapsedTraceNodes && state.collapsedTraceNodes.has(path);
    const hasChildren = node.children && node.children.length;
    const active = state.selectedNode && state.selectedNode.id === node.id;
    const typeClass = ['op', 'http', 'entry', 'call', 'db'].includes(node.type) ? node.type : 'call';
    const duration = node.durUsTotal != null ? formatMs(node.durUsTotal / 1000) : (node.durUs != null ? formatMs(node.durUs / 1000) : '');
    return `<div class="trace-node">
      <div class="trace-row ${active ? 'active' : ''} ${node.errorCount ? 'error' : ''}" data-node="${path}">
        <span class="trace-chevron ${hasChildren ? (collapsed ? '' : 'open') : ''}" data-toggle="${hasChildren ? path : ''}">${hasChildren ? '▶' : ''}</span>
        <span class="trace-type ${typeClass}">${esc(nodeTypeLabel(node.type))}</span>
        <span class="trace-title" title="${esc(node.title)}${node.symbol ? ` · ${esc(node.symbol)}` : ''}">${esc(node.title)}</span>
        ${node.count > 1 ? `<span class="badge" style="padding:0 4px;font-size:8.5px">×${node.count}</span>` : ''}
        ${node.errorCount ? `<span class="badge err" style="padding:0 4px;font-size:8.5px">${node.errorCount}</span>` : ''}
        ${duration ? `<span class="trace-duration">${esc(duration)}</span>` : ''}
      </div>
      ${hasChildren && !collapsed ? `<div class="trace-children">${traceTreeHtml(node.children, depth + 1, path)}</div>` : ''}
    </div>`;
  }).join('');
}

function buildNodeMap(nodes, prefix = '', map = new Map()) {
  (nodes || []).forEach((node, index) => {
    const path = prefix ? `${prefix}-${index}` : String(index);
    map.set(path, node);
    buildNodeMap(node.children, path, map);
  });
  return map;
}

function metaText(value) {
  if (value == null) return '';
  try {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function detailHtml() {
  const detail = state.traceDetail;
  const node = state.selectedNode;
  if (!detail) {
    return `<div class="detail-empty">
      <div style="font-size:24px;color:var(--accent);margin-bottom:8px">⌁</div>
      选择左侧一条轨迹，看看请求实际走了哪条路。
    </div>`;
  }
  if (!node) {
    return `<div class="detail-section">
      <div class="detail-title">${esc(detail.summary.title)}</div>
      <div class="detail-sub">${esc(detail.summary.page || detail.summary.url || '')}</div>
      <dl class="kv">
        <dt>轨迹 ID</dt><dd class="mono">${esc(detail.summary.id)}</dd>
        <dt>状态</dt><dd>${esc(detail.summary.status)}</dd>
        <dt>耗时</dt><dd>${esc(formatMs(detail.summary.durationMs))}</dd>
        <dt>步骤</dt><dd>${detail.summary.stepCount}</dd>
        <dt>原始调用</dt><dd>${detail.summary.rawCallCount}</dd>
        <dt>事件</dt><dd>${detail.summary.eventCount}</dd>
        <dt>错误</dt><dd>${detail.summary.errorCount}</dd>
        <dt>探针</dt><dd>${esc((detail.probes || []).map((p) => p.id || p.kind || '').join(', ') || '无')}</dd>
        <dt>静态命中</dt><dd>${detail.indexHit != null ? `${detail.indexHit} 命中 / ${detail.indexMiss || 0} 未命中` : '未启用'}</dd>
      </dl>
      ${detail.warnings && detail.warnings.length ? `<div class="detail-section"><h4>警告</h4>${detail.warnings.map((w) => `<div class="faint small">${esc(w.code)}：${esc(w.message)}</div>`).join('')}</div>` : ''}
      <div class="detail-actions">
        <button class="btn small ghost" id="traceExport">导出 JSONL</button>
      </div>
      <div class="detail-ai faint small" style="line-height:1.7">点击左侧树中的一个节点，可以看它的参数、SQL 和源码位置，也可以让 AI 结合静态代码解释它。</div>
    </div>`;
  }
  const fileAbs = node.file ? String(node.file).replace(/\\/g, '/') : '';
  const rootAbs = (state.project && state.project.root ? String(state.project.root) : '').replace(/\\/g, '/').replace(/\/$/, '');
  const fileRel = rootAbs && fileAbs.startsWith(rootAbs + '/') ? fileAbs.slice(rootAbs.length + 1) : fileAbs;
  const meta = node.meta && Object.keys(node.meta).length ? metaText(node.meta) : '';
  return `<div class="detail-section">
    <div class="detail-title">${esc(node.title)}</div>
    <div class="detail-sub">${esc(node.subtitle || node.symbol || '')}</div>
    <dl class="kv">
      <dt>类型</dt><dd>${esc(nodeTypeLabel(node.type))}</dd>
      <dt>耗时</dt><dd>${node.durUsTotal != null ? formatMs(node.durUsTotal / 1000) : node.durUs != null ? formatMs(node.durUs / 1000) : '—'}</dd>
      <dt>次数</dt><dd>${node.count || 1}</dd>
      <dt>错误</dt><dd style="${node.errorCount ? 'color:var(--danger)' : ''}">${node.errorCount || 0}</dd>
      ${node.statusCode ? `<dt>状态码</dt><dd>${node.statusCode}</dd>` : ''}
      ${node.symbol ? `<dt>符号</dt><dd class="mono">${esc(node.symbol)}</dd>` : ''}
      ${fileRel ? `<dt>源码</dt><dd class="mono" title="${esc(fileAbs)}">${esc(fileRel)}${node.line ? `:${node.line}${node.endLine && node.endLine > node.line ? `–${node.endLine}` : ''}` : ''}</dd>` : ''}
    </dl>
    ${fileRel ? `<div class="detail-actions">
      <button class="btn small" id="traceOpenSource">打开源码</button>
      ${state.project ? '' : '<span class="faint small" style="align-self:center">先打开项目才能跳源码</span>'}
    </div>` : ''}
  </div>
  ${node.sql ? `<div class="detail-section"><h4>SQL</h4><div class="code-snippet">${esc(node.sql)}</div></div>` : ''}
  ${node.params && node.params.length ? `<div class="detail-section"><h4>参数</h4><div class="code-snippet">${esc(metaText(node.params))}</div></div>` : ''}
  ${meta ? `<div class="detail-section"><h4>上下文</h4><div class="code-snippet">${esc(meta.slice(0, 4000))}</div></div>` : ''}
  <div class="detail-section detail-ai">
    <button class="btn small primary" id="traceAskAi">让 AI 结合代码解释这个节点</button>
    <button class="btn small ghost" id="traceCopyNode" style="margin-left:6px">复制节点信息</button>
  </div>
  <div class="detail-actions"><button class="btn small ghost" id="traceExport">导出整条轨迹</button></div>`;
}

function tracePrompt() {
  const detail = state.traceDetail;
  const node = state.selectedNode;
  if (!detail || !node) return '';
  const file = node.file ? `，源码位置 ${String(node.file).replace(/\\/g, '/')}${node.line ? `:${node.line}` : ''}${node.endLine && node.endLine > node.line ? `–${node.endLine}` : ''}` : '，没有命中静态源码位置';
  return `请解释这条运行轨迹里的节点「${node.title}」（类型 ${nodeTypeLabel(node.type)}，耗时 ${formatMs((node.durUsTotal || node.durUs || 0) / 1000)}，执行 ${node.count || 1} 次）${file}。\n\n请结合我当前打开的项目代码，说明：1）它对应哪段静态代码；2）为什么会在这次操作里被调用；3）如果它是 SQL，参数和查询条件意味着什么；4）有哪些点需要我实际验证。明确区分轨迹证据和静态推断。\n\n轨迹：${detail.summary.title}（${detail.summary.id}）`;
}

function renderTraceList() {
  const box = document.getElementById('traceList');
  if (box) box.innerHTML = traceListHtml(state.traces || []);
  const count = state.traces && state.traces.length ? state.traces.length : 0;
  const label = document.getElementById('traceCountLabel');
  if (label) label.textContent = `${count} 条`;
  const showAllBtn = document.getElementById('traceShowAll');
  if (showAllBtn) showAllBtn.textContent = state.traceShowAll ? '只看功能' : '显示全部';
  setNavCount(state.tracesTotal || count);
}

function renderTree() {
  const box = document.getElementById('traceTree');
  if (!box) return;
  if (!state.traceDetail) {
    box.innerHTML = '<div class="detail-empty">选择左侧一条轨迹</div>';
    return;
  }
  box.innerHTML = traceTreeHtml(state.traceDetail.roots || []) || '<div class="detail-empty">这条轨迹没有可重建的节点</div>';
}

function renderDetail() {
  const box = document.getElementById('traceDetailBody');
  if (box) box.innerHTML = detailHtml();
  bindDetailActions();
}

function bindDetailActions() {
  const exportBtn = document.getElementById('traceExport');
  if (exportBtn) exportBtn.addEventListener('click', () => exportTrace(state.selectedTraceId));
  const openBtn = document.getElementById('traceOpenSource');
  if (openBtn) {
    openBtn.addEventListener('click', async () => {
      if (!state.project) return toast('请先在「项目阅读」打开源码所在项目', 'warn');
      if (!state.selectedNode || !state.selectedNode.file) return;
      await openFile(state.selectedNode.file, state.selectedNode.line || 1, { endLine: state.selectedNode.endLine || 0 });
    });
  }
  const askBtn = document.getElementById('traceAskAi');
  if (askBtn) {
    askBtn.addEventListener('click', () => {
      if (!state.project) return toast('请先打开项目，AI 才能结合静态代码解释', 'warn');
      const prompt = tracePrompt();
      if (!prompt) return;
      navigate('project');
      setTimeout(() => window.dispatchEvent(new CustomEvent('xunji:ask-ai', { detail: prompt })), 120);
    });
  }
  const copyBtn = document.getElementById('traceCopyNode');
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      const node = state.selectedNode;
      if (!node) return;
      copyText(metaText(node), '节点信息已复制');
    });
  }
}

export async function loadTraces({ quiet = false } = {}) {
  if (loading) return;
  loading = true;
  try {
    const data = await fetchJson(`/v1/traces?limit=200&hidePseudo=${state.traceShowAll ? '0' : '1'}`);
    const previous = state.selectedTraceId;
    setState({
      traces: data.traces || [],
      tracesTotal: data.total || 0,
      tracesHidden: data.hiddenPseudo || 0,
      traceStats: data.stats || null
    });
    const status = state.daemon && state.daemon.status;
    if (status) {
      status.traceCount = data.stats ? data.stats.traceCount : status.traceCount;
    }
    renderTraceList();
    const statsEl = document.getElementById('traceStatsLine');
    if (statsEl) {
      const s = data.stats || {};
      statsEl.textContent = `轨迹 ${data.total || 0} 条 · 事件 ${s.eventCount || 0} 条${data.hiddenPseudo ? ` · 已隐藏 ${data.hiddenPseudo} 条非功能轨迹` : ''}`;
    }
    const selectedStillExists = (data.traces || []).some((t) => t.id === previous);
    if (data.traces && data.traces.length && (!selectedStillExists || !state.traceDetail)) {
      await selectTrace(data.traces[0].id);
    } else if (!data.traces || !data.traces.length) {
      setState({ selectedTraceId: null, traceDetail: null, selectedNode: null });
      renderTree();
      renderDetail();
    } else if (selectedStillExists) {
      renderTraceList();
    }
    return data;
  } catch (err) {
    if (!quiet) {
      const box = document.getElementById('traceList');
      if (box) box.innerHTML = `<div class="detail-empty">读取轨迹失败：<br>${esc(err.message || err)}<br><br><button class="btn small" id="traceRetry">重试</button></div>`;
      document.getElementById('traceRetry')?.addEventListener('click', () => loadTraces());
    }
    return null;
  } finally {
    loading = false;
  }
}

export async function selectTrace(traceId, { force = false } = {}) {
  if (!traceId) return;
  if (!force && state.selectedTraceId === traceId && state.traceDetail) return;
  const token = ++detailToken;
  setState({ selectedTraceId: traceId, selectedNode: null, traceDetail: null, traceNodeMap: null });
  renderTraceList();
  renderTree();
  renderDetail();
  try {
    const detail = await fetchJson(`/v1/traces/${encodeURIComponent(traceId)}`);
    if (token !== detailToken) return;
    setState({
      traceDetail: detail,
      selectedNode: null,
      collapsedTraceNodes: new Set(),
      traceNodeMap: buildNodeMap(detail.roots || [])
    });
    renderTraceList();
    renderTree();
    renderDetail();
    const title = document.getElementById('traceDetailTitle');
    if (title) title.textContent = detail.summary.title || traceId;
  } catch (err) {
    if (token !== detailToken) return;
    const box = document.getElementById('traceTree');
    if (box) box.innerHTML = `<div class="detail-empty">读取轨迹详情失败：<br>${esc(err.message || err)}</div>`;
    toast(`读取轨迹失败：${err.message || err}`, 'err');
  }
}

async function clearTraces() {
  if (!state.traces.length) return;
  if (!window.confirm(`确定清空全部 ${state.tracesTotal || state.traces.length} 条轨迹吗？此操作不可恢复。`)) return;
  try {
    const res = await fetch(`${daemonUrl()}/v1/traces`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setState({ selectedTraceId: null, traceDetail: null, selectedNode: null, traces: [], tracesTotal: 0 });
    renderTraceList();
    renderTree();
    renderDetail();
    toast('轨迹已清空', 'ok');
  } catch (err) {
    toast(`清空失败：${err.message || err}`, 'err');
  }
}

function emptyDaemonHtml() {
  return `<div class="empty-state">
    <div class="empty-mark">⌁</div>
    <h2>还没有连上守护进程</h2>
    <p>运行轨迹依赖本机的循迹守护进程。启动后，再接上浏览器探针或 Java Agent，轨迹会实时出现在这里。</p>
    <div class="empty-actions">
      <button class="btn primary" id="traceGoSetup">去接入向导</button>
      <button class="btn" id="traceRetryDaemon">重新检查</button>
    </div>
  </div>`;
}

export async function renderTracesPage(container) {
  cleanupFns.forEach((fn) => fn());
  cleanupFns = [];
  setTopbar('运行轨迹', '真实请求经过的路径；先看轨迹，再回源码验证', '<button class="btn small" id="traceRefresh">刷新</button>');
  document.getElementById('traceRefresh')?.addEventListener('click', () => loadTraces());

  const daemon = await refreshDaemon();
  if (!daemon || !daemon.connected) {
    container.innerHTML = `<div class="traces-page"><div class="trace-toolbar"><span class="faint small">守护进程：${esc(daemonUrl())}</span><span class="spacer"></span><button class="btn small" id="traceGoSetup2">接入向导</button></div><div style="flex:1">${emptyDaemonHtml()}</div></div>`;
    document.getElementById('traceGoSetup')?.addEventListener('click', () => navigate('setup'));
    document.getElementById('traceGoSetup2')?.addEventListener('click', () => navigate('setup'));
    document.getElementById('traceRetryDaemon')?.addEventListener('click', async () => {
      await refreshDaemon();
      renderTracesPage(container);
    });
    return () => {};
  }

  container.innerHTML = `<div class="traces-page">
    <div class="trace-toolbar">
      <input class="input" id="traceFilter" placeholder="筛选操作、页面、探针…" value="${esc(state.traceQuery)}" />
      <button class="btn small ghost" id="traceShowAll">${state.traceShowAll ? '只看功能' : '显示全部'}</button>
      <button class="btn small ghost" id="tracePause">${state.tracePaused ? '继续刷新' : '暂停刷新'}</button>
      <span class="faint small" id="traceStatsLine">正在读取轨迹…</span>
      <span class="spacer"></span>
      <button class="btn small danger" id="traceClear">清空</button>
      <button class="btn small" id="traceGoSetup">接入向导</button>
    </div>
    <div class="trace-body">
      <section class="trace-list-pane">
        <div class="pane-head"><span class="title">操作</span><span class="faint small" id="traceCountLabel">0 条</span><span class="spacer"></span><span class="faint small">${esc(daemonUrl())}</span></div>
        <div class="trace-list" id="traceList"></div>
      </section>
      <section class="trace-tree-pane">
        <div class="pane-head"><span class="title" id="traceDetailTitle">轨迹树</span><span class="spacer"></span><span class="faint small">点击节点看证据</span></div>
        <div class="trace-tree" id="traceTree"></div>
      </section>
      <aside class="detail-pane">
        <div class="pane-head"><span class="title">节点证据</span><span class="spacer"></span><button class="btn small ghost" id="traceCopyTrace">复制轨迹 ID</button></div>
        <div class="detail-body" id="traceDetailBody"></div>
      </aside>
    </div>
  </div>`;

  const filter = document.getElementById('traceFilter');
  filter.addEventListener('input', () => {
    state.traceQuery = filter.value;
    renderTraceList();
  });
  document.getElementById('traceShowAll').addEventListener('click', async () => {
    state.traceShowAll = !state.traceShowAll;
    await loadTraces();
  });
  document.getElementById('tracePause').addEventListener('click', () => {
    state.tracePaused = !state.tracePaused;
    document.getElementById('tracePause').textContent = state.tracePaused ? '继续刷新' : '暂停刷新';
  });
  document.getElementById('traceClear').addEventListener('click', clearTraces);
  document.getElementById('traceGoSetup').addEventListener('click', () => navigate('setup'));
  document.getElementById('traceCopyTrace').addEventListener('click', () => {
    if (!state.selectedTraceId) return toast('尚未选择轨迹', 'warn');
    copyText(state.selectedTraceId, '轨迹 ID 已复制');
  });

  document.getElementById('traceList').addEventListener('click', (event) => {
    if (event.target.closest('#traceShowAllEmpty')) {
      state.traceShowAll = true;
      loadTraces();
      return;
    }
    const card = event.target.closest('[data-trace]');
    if (card) selectTrace(card.dataset.trace);
  });
  document.getElementById('traceTree').addEventListener('click', (event) => {
    const toggle = event.target.closest('[data-toggle]');
    if (toggle && toggle.dataset.toggle) {
      const id = toggle.dataset.toggle;
      if (!state.collapsedTraceNodes) state.collapsedTraceNodes = new Set();
      if (state.collapsedTraceNodes.has(id)) state.collapsedTraceNodes.delete(id);
      else state.collapsedTraceNodes.add(id);
      renderTree();
      return;
    }
    const row = event.target.closest('[data-node]');
    if (!row || !state.traceDetail) return;
    const node = state.traceNodeMap ? state.traceNodeMap.get(row.dataset.node) : null;
    if (node) {
      setState({ selectedNode: node });
      renderTree();
      renderDetail();
    }
  });

  renderTree();
  renderDetail();
  await loadTraces();

  pollTimer = window.setInterval(() => {
    if (!state.tracePaused && !document.hidden) loadTraces({ quiet: true });
  }, 3000);
  const onVisible = () => {
    if (!document.hidden) loadTraces({ quiet: true });
  };
  document.addEventListener('visibilitychange', onVisible);
  cleanupFns.push(() => {
    clearInterval(pollTimer);
    pollTimer = 0;
    document.removeEventListener('visibilitychange', onVisible);
  });
  return () => {
    cleanupFns.forEach((fn) => fn());
    cleanupFns = [];
  };
}
