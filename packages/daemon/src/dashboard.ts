/**
 * 守护进程自带的调试面板（纯 HTML + 原生 JS，无外部依赖）。
 * 不是最终用户界面；最终入口是 VS Code 插件。它用于验证 API、查看原始路径。
 */

export function dashboardHtml(version: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>循迹 · 执行轨迹</title>
<style>
  :root {
    --bg: #0b1020;
    --bg2: #111830;
    --panel: #151d36;
    --line: #243052;
    --text: #dce6ff;
    --muted: #7d8bb3;
    --accent: #5eead4;
    --accent2: #60a5fa;
    --warn: #fbbf24;
    --err: #fb7185;
    --ok: #34d399;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    font: 13px/1.5 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
    background: radial-gradient(1200px 700px at 20% -10%, #1b2a55 0%, var(--bg) 55%);
    color: var(--text);
    overflow: hidden;
  }
  .app { display: flex; height: 100vh; }
  aside {
    width: 360px; min-width: 300px; display: flex; flex-direction: column;
    background: rgba(10, 15, 32, 0.72); border-right: 1px solid var(--line);
    backdrop-filter: blur(10px);
  }
  header {
    padding: 16px 16px 12px; border-bottom: 1px solid var(--line);
  }
  .brand { display: flex; align-items: center; gap: 10px; }
  .logo {
    width: 28px; height: 28px; border-radius: 8px;
    background: linear-gradient(135deg, var(--accent), var(--accent2));
    display: grid; place-items: center; color: #06121f; font-weight: 800;
    box-shadow: 0 0 24px rgba(94, 234, 212, 0.25);
  }
  .brand b { font-size: 15px; letter-spacing: 0.5px; }
  .brand small { color: var(--muted); font-size: 11px; }
  #conn { margin-left: auto; display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 11px; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); }
  .dot.on { background: var(--ok); box-shadow: 0 0 10px var(--ok); }
  .dot.off { background: var(--err); }
  .search { padding: 10px 14px; border-bottom: 1px solid var(--line); }
  .search input {
    width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line);
    background: #0d1428; color: var(--text); outline: none; font-size: 12px;
  }
  .search input:focus { border-color: var(--accent2); }
  #list { flex: 1; overflow: auto; padding: 8px; }
  .trace {
    padding: 10px 11px; margin: 4px 0; border-radius: 10px; cursor: pointer;
    border: 1px solid transparent; transition: background .15s, border-color .15s;
  }
  .trace:hover { background: rgba(96, 165, 250, 0.08); }
  .trace.active { background: rgba(94, 234, 212, 0.08); border-color: rgba(94, 234, 212, 0.35); }
  .t1 { display: flex; align-items: center; gap: 7px; font-weight: 600; }
  .t1 .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .t2 { color: var(--muted); font-size: 11px; margin-top: 4px; }
  .t3 { color: #5f6c92; font-size: 10.5px; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pill {
    display: inline-flex; align-items: center; height: 18px; padding: 0 6px;
    border-radius: 999px; font-size: 10px; font-weight: 600; background: #1e2b4d; color: #a9bbeb;
    flex: none;
  }
  .pill.click { background: rgba(96,165,250,.16); color: #93c5fd; }
  .pill.input { background: rgba(94,234,212,.14); color: #5eead4; }
  .pill.change { background: rgba(251,191,36,.14); color: #fcd34d; }
  .pill.boot, .pill.server { background: rgba(167,139,250,.14); color: #c4b5fd; }
  .pill.err { background: rgba(251,113,133,.16); color: #fda4af; }
  .pill.warn { background: rgba(251,191,36,.14); color: #fcd34d; }
  .pill.ok { background: rgba(52,211,153,.14); color: #6ee7b7; }
  aside footer {
    border-top: 1px solid var(--line); padding: 10px 14px; color: var(--muted); font-size: 10.5px;
    display: flex; gap: 10px; flex-wrap: wrap;
  }
  aside footer b { color: #b8c6ef; font-weight: 600; }
  main { flex: 1; overflow: auto; position: relative; }
  #empty {
    height: 100%; display: grid; place-items: center; color: var(--muted); text-align: center;
  }
  #empty .big { font-size: 42px; opacity: .35; margin-bottom: 10px; }
  #detail { padding: 26px 30px 60px; max-width: 1100px; }
  .dhead { border-bottom: 1px solid var(--line); padding-bottom: 16px; margin-bottom: 14px; }
  .dtitle { display: flex; align-items: center; gap: 10px; font-size: 22px; font-weight: 700; letter-spacing: .2px; }
  .dmeta { color: var(--muted); font-size: 12px; margin-top: 8px; display: flex; gap: 14px; flex-wrap: wrap; }
  .dmeta code { color: #9fb2e6; background: #0d1428; padding: 1px 6px; border-radius: 5px; }
  .actions { margin-top: 12px; display: flex; gap: 8px; flex-wrap: wrap; }
  button {
    background: #172140; color: #cfe0ff; border: 1px solid var(--line); border-radius: 8px;
    padding: 6px 11px; cursor: pointer; font-size: 12px;
  }
  button:hover { border-color: var(--accent2); color: white; }
  button.primary { background: linear-gradient(135deg, #1f6f68, #1e4d86); border-color: transparent; color: #eafffb; }
  .stats { display: grid; grid-template-columns: repeat(5, minmax(90px, 1fr)); gap: 10px; margin: 18px 0; }
  .stat { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; }
  .stat .v { font-size: 19px; font-weight: 700; color: #e8f0ff; }
  .stat .k { color: var(--muted); font-size: 10.5px; margin-top: 2px; }
  .warnbox {
    border: 1px solid rgba(251,191,36,.25); background: rgba(251,191,36,.07);
    color: #f5d68a; padding: 9px 12px; border-radius: 9px; margin: 8px 0; font-size: 12px;
  }
  .steps { border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
  .step { border-bottom: 1px solid rgba(36,48,82,.7); }
  .step:last-child { border-bottom: none; }
  .steprow {
    display: flex; align-items: center; gap: 9px; padding: 9px 12px; cursor: default;
    min-height: 38px;
  }
  .steprow:hover { background: rgba(96,165,250,.05); }
  .ico {
    width: 20px; height: 20px; border-radius: 6px; display: grid; place-items: center;
    font-size: 10px; font-weight: 800; flex: none; background: #1d2949; color: #9fb2e6;
  }
  .ico.op { background: rgba(94,234,212,.14); color: #5eead4; }
  .ico.http { background: rgba(96,165,250,.16); color: #93c5fd; }
  .ico.entry { background: rgba(167,139,250,.16); color: #c4b5fd; }
  .ico.call { background: rgba(148,163,184,.13); color: #cbd5e1; }
  .ico.db { background: rgba(251,191,36,.14); color: #fcd34d; }
  .stitle { font-weight: 600; color: #e2ebff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { color: var(--muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  .cnt {
    font-size: 10px; color: #06121f; background: var(--accent); border-radius: 999px;
    padding: 1px 6px; font-weight: 800; flex: none;
  }
  .dur { color: #8fa1cf; font-size: 10.5px; flex: none; width: 64px; text-align: right; }
  .loc { color: #6f83b8; font-size: 10.5px; flex: none; max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .loc.has { color: #7dd3fc; cursor: pointer; }
  .err { color: var(--err); font-size: 10.5px; }
  .detailbody { padding: 0 12px 10px 41px; }
  details { color: #9fb0d9; font-size: 11.5px; }
  summary { cursor: pointer; color: #7f92c2; }
  pre {
    margin: 6px 0 0; padding: 8px 10px; background: #0a1022; border: 1px solid #1c2748;
    border-radius: 8px; overflow: auto; color: #a9c1f5; font-size: 11px;
  }
  .sql { color: #fcd34d; }
  .empty2 { color: var(--muted); padding: 30px; text-align: center; }
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-thumb { background: #223055; border-radius: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
</style>
</head>
<body>
<div class="app">
  <aside>
    <header>
      <div class="brand">
        <div class="logo">循</div>
        <div>
          <b>循迹</b>
          <div><small>Xunji v${version} · 运行时轨迹</small></div>
        </div>
        <div id="conn"><span class="dot" id="dot"></span><span id="connText">连接中</span></div>
      </div>
    </header>
    <div class="search"><input id="filter" placeholder="过滤操作标题 / 页面（按 / 聚焦）"></div>
    <div id="list"><div class="empty2">等待探针上报…</div></div>
    <footer>
      <span>轨迹 <b id="stTraces">0</b></span>
      <span>事件 <b id="stEvents">0</b></span>
      <span>探针 <b id="stProbes">0</b></span>
      <span>索引 <b id="stIndex">-</b></span>
      <a href="/demo" target="_blank" style="color:#7dd3fc;margin-left:auto;text-decoration:none">演示页 ↗</a>
    </footer>
  </aside>
  <main>
    <div id="empty">
      <div>
        <div class="big">⌁</div>
        <div>左侧选择一次操作，查看按真实执行顺序重建的调用路径</div>
        <div style="margin-top:8px;font-size:11px;color:#5f6c92">探针 → 守护进程 → 折叠降噪 → 源码定位</div>
      </div>
    </div>
    <div id="detail" style="display:none"></div>
  </main>
</div>
<script>
(function () {
  var traces = [];
  var selectedId = null;
  var detail = null;
  var filter = '';
  var timer = null;
  var deepLinkId = (function () {
    var m = /^#trace=(.+)$/.exec(location.hash || '');
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
  })();

  var q = function (s) { return document.querySelector(s); };
  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }
  function fmtDur(us) {
    if (us == null || !isFinite(us)) return '';
    if (us < 1000) return Math.round(us) + 'µs';
    if (us < 1000000) return (us / 1000).toFixed(us < 10000 ? 1 : 0) + 'ms';
    return (us / 1000000).toFixed(2) + 's';
  }
  function fmtMs(ms) {
    if (ms == null) return '';
    if (ms < 1000) return Math.round(ms) + 'ms';
    return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's';
  }
  function fmtTime(ts) {
    var d = new Date(ts);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  var KIND = { click: '点击', input: '输入', change: '切换', submit: '提交', enter: '回车', boot: '加载', server: '服务端' };
  var ICON = { op: 'OP', http: 'H', entry: 'EN', call: 'ƒ', db: 'DB' };

  async function getJson(url, options) {
    var res = await fetch(url, options || {});
    if (!res.ok) throw new Error(url + ' -> ' + res.status);
    return res.json();
  }

  async function loadStatus() {
    try {
      var s = await getJson('/v1/status');
      q('#dot').className = 'dot on';
      q('#connText').textContent = '在线';
      q('#stTraces').textContent = s.traceCount;
      q('#stEvents').textContent = s.eventCount;
      q('#stProbes').textContent = s.probes.length;
      q('#stIndex').textContent = s.index && s.index.builtAt ? (s.index.javaSymbols + '符号') : '未建立';
    } catch (e) {
      q('#dot').className = 'dot off';
      q('#connText').textContent = '离线';
    }
  }

  async function loadTraces() {
    try {
      var data = await getJson('/v1/traces?limit=100');
      traces = data.traces || [];
      renderList();
      if (!selectedId && deepLinkId) {
        var wanted = deepLinkId;
        deepLinkId = null;
        selectTrace(wanted);
      } else if (!selectedId && traces.length) selectTrace(traces[0].id);
      else if (selectedId && !traces.some(function (t) { return t.id === selectedId; })) {
        selectedId = null;
        detail = null;
        renderDetail();
        if (location.hash) history.replaceState(null, '', location.pathname + location.search);
      }
    } catch (e) {
      // 离线时保持旧列表
    }
  }

  function renderList() {
    var box = q('#list');
    var list = traces.filter(function (t) {
      if (!filter) return true;
      var s = (t.title + ' ' + (t.page || '') + ' ' + (t.probes || []).join(' ')).toLowerCase();
      return s.indexOf(filter) >= 0;
    });
    if (!list.length) {
      box.innerHTML = '<div class="empty2">' + (traces.length ? '没有匹配的轨迹' : '等待探针上报…') + '</div>';
      return;
    }
    box.innerHTML = list.map(function (t) {
      var kind = t.kind || 'server';
      var active = t.id === selectedId ? ' active' : '';
      var statusPill = t.status === 'error'
        ? '<span class="pill err">错误</span>'
        : (t.status === 'warn' ? '<span class="pill warn">注意</span>' : '');
      return '<div class="trace' + active + '" data-id="' + esc(t.id) + '">' +
        '<div class="t1"><span class="pill ' + esc(kind) + '">' + esc(KIND[kind] || kind) + '</span>' +
        '<span class="title">' + esc(t.title) + '</span>' + statusPill + '</div>' +
        '<div class="t2">' + fmtTime(t.startedAt) + ' · ' + fmtMs(t.durationMs) + ' · ' +
        t.stepCount + ' 步 / ' + t.rawCallCount + ' 调用' + (t.truncated ? ' · 已截断' : '') + '</div>' +
        '<div class="t3">' + esc(t.page || '') + (t.probes && t.probes.length ? ' · ' + esc(t.probes.join(' + ')) : '') + '</div>' +
        '</div>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('.trace'), function (el) {
      el.addEventListener('click', function () { selectTrace(el.getAttribute('data-id')); });
    });
  }

  async function selectTrace(id) {
    selectedId = id;
    if (location.hash !== '#trace=' + encodeURIComponent(id)) {
      history.replaceState(null, '', location.pathname + location.search + '#trace=' + encodeURIComponent(id));
    }
    renderList();
    try {
      detail = await getJson('/v1/traces/' + encodeURIComponent(id));
      renderDetail();
    } catch (e) {
      detail = null;
      q('#detail').innerHTML = '<div class="empty2">加载失败：' + esc(e.message) + '</div>';
    }
  }

  function metaBlock(step) {
    var parts = [];
    if (step.symbol) parts.push('symbol: ' + step.symbol);
    var m = step.meta || {};
    if (m.args && m.args.length) parts.push('args: ' + JSON.stringify(m.args));
    if (m.thread) parts.push('thread: ' + m.thread);
    if (m.url) parts.push('url: ' + m.url);
    if (step.params) parts.push('params: ' + JSON.stringify(step.params));
    if (m.rowCount != null) parts.push('rows: ' + m.rowCount);
    if (m.sourceNote) parts.push('说明: ' + m.sourceNote);
    if (step.subtitle) parts.push('detail: ' + step.subtitle);
    if (!parts.length) return '';
    return '<details><summary>参数 / 上下文</summary><pre>' + esc(parts.join('\\n')) + '</pre></details>';
  }

  function renderDetail() {
    var box = q('#detail');
    if (!detail) {
      box.style.display = 'none';
      q('#empty').style.display = '';
      return;
    }
    q('#empty').style.display = 'none';
    box.style.display = '';
    var s = detail.summary;
    var st = detail.stats;
    var loc = function (step) {
      if (!step.file) return '<span class="loc"></span>';
      var text = step.file.split(/[\\\\/]/).slice(-2).join('/') + ':' + step.line;
      return '<span class="loc has" title="' + esc(step.file + ':' + step.line) + '">' + esc(text) + '</span>';
    };
    var warnings = (detail.warnings || []).map(function (w) {
      return '<div class="warnbox">' + esc(w.message) + '</div>';
    }).join('');
    var steps = (detail.steps || []).map(function (step) {
      var pad = step.depth * 16;
      var count = step.count > 1 ? '<span class="cnt">×' + step.count + '</span>' : '';
      var dur = step.durUs != null ? fmtDur(step.durUs) : '';
      var sql = step.sql ? '<div class="detailbody"><pre class="sql">' + esc(step.sql) + '</pre></div>' : '';
      var err = step.errorCount ? '<span class="err">错误×' + step.errorCount + '</span>' : '';
      var subtitle = step.subtitle ? '<span class="sub">' + esc(step.subtitle) + '</span>' : '<span class="sub"></span>';
      return '<div class="step">' +
        '<div class="steprow" style="padding-left:' + (12 + pad) + 'px">' +
        '<span class="ico ' + esc(step.nodeType) + '">' + esc(ICON[step.nodeType] || '·') + '</span>' +
        '<span class="stitle">' + esc(step.title) + '</span>' + count + subtitle + err +
        '<span class="dur">' + dur + '</span>' + loc(step) + '</div>' +
        (step.sql ? sql : '<div class="detailbody">' + metaBlock(step) + '</div>') +
        '</div>';
    }).join('');

    box.innerHTML =
      '<div class="dhead">' +
        '<div class="dtitle"><span class="pill ' + esc(s.kind) + '">' + esc(KIND[s.kind] || s.kind) + '</span>' + esc(s.title) + '</div>' +
        '<div class="dmeta">' +
          '<span>' + fmtTime(s.startedAt) + '</span><span>耗时 ' + fmtMs(s.durationMs) + '</span>' +
          '<span>' + s.eventCount + ' 事件</span><span>' + s.stepCount + ' 步</span>' +
          '<span>' + s.rawCallCount + ' 次调用</span><span>' + s.probes.length + ' 个探针</span>' +
          '<span>trace <code>' + esc(s.id) + '</code></span>' +
          (s.page ? '<span>页面 <code>' + esc(s.page) + '</code></span>' : '') +
        '</div>' +
        '<div class="actions">' +
          '<button class="primary" id="copyPrompt">复制讲解提示词</button>' +
          '<button id="exportBtn">导出 JSONL</button>' +
          '<button id="refreshBtn">刷新</button>' +
        '</div>' +
      '</div>' +
      warnings +
      '<div class="stats">' +
        '<div class="stat"><div class="v">' + st.rawCallCount + '</div><div class="k">方法调用</div></div>' +
        '<div class="stat"><div class="v">' + st.uniqueSymbolCount + '</div><div class="k">唯一符号</div></div>' +
        '<div class="stat"><div class="v">' + st.stepCount + '</div><div class="k">折叠后节点</div></div>' +
        '<div class="stat"><div class="v">' + Math.round(st.reduction * 100) + '%</div><div class="k">降噪比例</div></div>' +
        '<div class="stat"><div class="v" style="color:' + (st.errorCount ? '#fb7185' : '#34d399') + '">' + st.errorCount + '</div><div class="k">错误节点</div></div>' +
      '</div>' +
      '<div class="steps">' + (steps || '<div class="empty2">没有可展示的步骤</div>') + '</div>';

    q('#refreshBtn').addEventListener('click', function () { selectTrace(selectedId); });
    q('#exportBtn').addEventListener('click', async function () {
      var res = await fetch('/v1/traces/' + encodeURIComponent(selectedId) + '/export', { method: 'POST' });
      var blob = await res.blob();
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'xunji-' + selectedId + '.jsonl';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    });
    q('#copyPrompt').addEventListener('click', function () {
      var lines = ['请解释这次用户操作的真实执行路径。', '操作：' + s.title + '（页面 ' + (s.page || '-') + '）', ''];
      (detail.steps || []).forEach(function (step, i) {
        lines.push((i + 1) + '. [' + step.nodeType + '] ' + step.title + (step.count > 1 ? ' ×' + step.count : '') +
          (step.file ? '  @ ' + step.file + ':' + step.line : '') + (step.sql ? '  SQL: ' + step.sql : ''));
      });
      navigator.clipboard.writeText(lines.join('\\n')).then(function () {
        var btn = q('#copyPrompt'); var old = btn.textContent;
        btn.textContent = '已复制'; setTimeout(function () { btn.textContent = old; }, 1200);
      });
    });
  }

  q('#filter').addEventListener('input', function (e) {
    filter = e.target.value.trim().toLowerCase();
    renderList();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === '/' && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault(); q('#filter').focus();
    } else if (e.key === 'Escape' && document.activeElement === q('#filter')) {
      q('#filter').value = ''; filter = ''; renderList(); q('#filter').blur();
    }
  });

  loadStatus();
  loadTraces();
  timer = setInterval(function () { loadStatus(); loadTraces(); }, 2500);
})();
</script>
</body>
</html>`;
}
