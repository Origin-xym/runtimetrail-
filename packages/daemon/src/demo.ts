/**
 * 内置演示页：不接任何业务项目，也能看到一条完整的
 * 「浏览器操作 -> HTTP -> 服务端入口 -> Service -> Mapper -> SQL」轨迹。
 *
 * 服务端事件由守护进程模拟（probe.id = demo-jvm），用途是：
 *   - 验证前端探针、跨进程 span 传播、折叠、SQL 展示
 *   - 给调试面板 / VS Code 插件提供稳定的样例数据
 * 真实项目请使用 packages/agent-java。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { XunjiEvent } from '@xunji/protocol';

import type { TraceStore } from './store.js';
import { newSpanId, sleep } from './util.js';

const DEMO_PROBE = { id: 'demo-jvm', lang: 'java' as const, kind: 'agent' as const, name: '内置演示服务' };
const DEMO_PREFIX = 'com.example.demo';

let seq = 0;
function mono(): number {
  return Number(process.hrtime.bigint());
}
function env(type: string, traceId: string, spanId: string, parentSpanId?: string | null): XunjiEvent {
  return {
    v: 1,
    probe: DEMO_PROBE,
    traceId,
    spanId,
    parentSpanId: parentSpanId || undefined,
    type,
    ts: Date.now(),
    mono: mono(),
    seq: ++seq
  };
}

export function demoHello(store: TraceStore): void {
  store.ingest(
    [
      {
        ...env('probe.hello', '-', newSpanId()),
        meta: {
          demo: true,
          agentVersion: 'demo',
          scope: DEMO_PREFIX,
          note: '守护进程内置演示，不是真实 JVM'
        }
      } as XunjiEvent
    ],
    Date.now()
  );
}

const GAMES = [
  { name: '赛博朋克 2077', price: 298, discount: 0.5 },
  { name: '艾尔登法环', price: 398, discount: 0.8 },
  { name: '博德之门 3', price: 298, discount: 0.9 },
  { name: '黑神话：悟空', price: 268, discount: 1 },
  { name: '荒野大镖客 2', price: 279, discount: 0.6 },
  { name: '巫师 3：狂猎', price: 127, discount: 0.4 },
  { name: '只狼：影逝二度', price: 268, discount: 0.5 },
  { name: '死亡搁浅', price: 198, discount: 0.35 },
  { name: '赛博朋克 2077：往日之影', price: 149, discount: 0.75 },
  { name: '城市：天际线 II', price: 218, discount: 0.85 },
  { name: '星空', price: 298, discount: 0.65 },
  { name: '霍格沃茨之遗', price: 298, discount: 0.5 },
  { name: '生化危机 4 重制版', price: 298, discount: 0.6 },
  { name: '战神：诸神黄昏', price: 398, discount: 0.8 },
  { name: '地平线：西之绝境', price: 398, discount: 0.7 },
  { name: '对马岛之魂', price: 298, discount: 0.55 },
  { name: '最终幻想 VII 重生', price: 446, discount: 0.9 },
  { name: '如龙 8', price: 298, discount: 0.7 },
  { name: '装甲核心 VI', price: 298, discount: 0.75 },
  { name: '匹诺曹的谎言', price: 298, discount: 0.45 },
  { name: '堕落之主', price: 298, discount: 0.4 },
  { name: '遗迹 2', price: 198, discount: 0.5 },
  { name: '心灵杀手 2', price: 298, discount: 0.6 },
  { name: '死亡空间 重制版', price: 298, discount: 0.45 },
  { name: '星球大战 绝地：幸存者', price: 298, discount: 0.5 },
  { name: '刺客信条：幻景', price: 298, discount: 0.4 }
];

interface DemoQuery {
  keyword: string;
  page: number;
  size: number;
  discount: boolean;
  minPrice: number;
}

function parseQuery(url: URL): DemoQuery {
  return {
    keyword: (url.searchParams.get('keyword') || '').trim(),
    page: Math.max(1, Number(url.searchParams.get('page') || '1') || 1),
    size: Math.max(1, Math.min(20, Number(url.searchParams.get('size') || '8') || 8)),
    discount: url.searchParams.get('discount') === '1',
    minPrice: Math.max(0, Number(url.searchParams.get('minPrice') || '0') || 0)
  };
}

export async function handleDemoApi(
  req: IncomingMessage,
  res: ServerResponse,
  store: TraceStore,
  url: URL
): Promise<void> {
  const q = parseQuery(url);
  const traceId = String(req.headers['x-xunji-trace-id'] || '') || `t-demo-${Date.now().toString(36)}`;
  const parentSpan = String(req.headers['x-xunji-span-id'] || '') || undefined;

  const entrySpan = newSpanId();
  const controllerSpan = newSpanId();
  const serviceSpan = newSpanId();
  const mapperSpan = newSpanId();

  const t0 = Date.now();
  const events: XunjiEvent[] = [];
  const push = (ev: XunjiEvent): void => {
    events.push(ev);
  };

  push({
    ...env('entry', traceId, entrySpan, parentSpan),
    method: 'GET',
    path: '/demo/api',
    query: url.searchParams.toString(),
    thread: 'demo-http-1'
  } as XunjiEvent);

  const controllerStart = process.hrtime.bigint();
  push({
    ...env('call.enter', traceId, controllerSpan, entrySpan),
    symbol: `${DEMO_PREFIX}.DemoController#handle`,
    callKind: 'method',
    args: [`keyword=${q.keyword || ''}`, `page=${q.page}`],
    argsTruncated: false,
    thread: 'demo-http-1'
  } as XunjiEvent);

  await sleep(8 + Math.random() * 18);

  const serviceStart = process.hrtime.bigint();
  push({
    ...env('call.enter', traceId, serviceSpan, controllerSpan),
    symbol: `${DEMO_PREFIX}.DemoService#search`,
    callKind: 'method',
    args: [`<DemoQuery>`, q.keyword || '<empty>'],
    argsTruncated: false,
    thread: 'demo-http-1'
  } as XunjiEvent);

  await sleep(10 + Math.random() * 25);

  const mapperStart = process.hrtime.bigint();
  push({
    ...env('call.enter', traceId, mapperSpan, serviceSpan),
    symbol: `${DEMO_PREFIX}.DemoMapper#selectGames`,
    callKind: 'method',
    args: [q.keyword || '<null>', q.page, q.size],
    argsTruncated: false,
    thread: 'demo-http-1'
  } as XunjiEvent);

  const filtered = GAMES.filter((g) => {
    if (q.keyword && !g.name.toLowerCase().includes(q.keyword.toLowerCase())) return false;
    if (q.discount && g.discount >= 1) return false;
    if (q.minPrice && g.price < q.minPrice) return false;
    return true;
  });
  const offset = (q.page - 1) * q.size;
  const pageItems = filtered.slice(offset, offset + q.size);

  const dbStart = process.hrtime.bigint();
  await sleep(3 + Math.random() * 9);
  const dbDurUs = Number((process.hrtime.bigint() - dbStart) / 1000n);
  push({
    ...env('db.exec', traceId, newSpanId(), mapperSpan),
    mapperSymbol: `${DEMO_PREFIX}.DemoMapper#selectGames`,
    dbKind: 'mysql',
    sql: 'SELECT id, name, price, discount FROM game WHERE status = ? AND (name LIKE ? OR name_en LIKE ?) AND discount < ? ORDER BY id DESC LIMIT ?, ?',
    params: [1, `%${q.keyword}%`, `%${q.keyword}%`, q.discount ? 1 : 2, offset, q.size],
    rowCount: pageItems.length,
    durUs: dbDurUs
  } as XunjiEvent);

  const mapperDurUs = Number((process.hrtime.bigint() - mapperStart) / 1000n);
  push({
    ...env('call.exit', traceId, mapperSpan, serviceSpan),
    symbol: `${DEMO_PREFIX}.DemoMapper#selectGames`,
    durUs: mapperDurUs,
    err: null
  } as XunjiEvent);

  // 列表组装：toItem 每个元素一次，apply 每个元素两次（原价 + 折扣价）。
  // 相同 symbol + 相同父节点会被守护进程折成一步，用来验证降噪。
  for (const item of pageItems) {
    const itemSpan = newSpanId();
    push({
      ...env('call.enter', traceId, itemSpan, serviceSpan),
      symbol: `${DEMO_PREFIX}.DemoService#toItem`,
      callKind: 'method',
      args: [item.name],
      argsTruncated: false,
      thread: 'demo-http-1'
    } as XunjiEvent);

    for (let i = 0; i < 2; i++) {
      const applySpan = newSpanId();
      push({
        ...env('call.enter', traceId, applySpan, itemSpan),
        symbol: `${DEMO_PREFIX}.Discount#apply`,
        callKind: 'method',
        args: [String(item.price), String(item.discount)],
        argsTruncated: false,
        thread: 'demo-http-1'
      } as XunjiEvent);
      await sleep(1);
      push({
        ...env('call.exit', traceId, applySpan, itemSpan),
        symbol: `${DEMO_PREFIX}.Discount#apply`,
        durUs: 1000,
        err: null
      } as XunjiEvent);
    }

    push({
      ...env('call.exit', traceId, itemSpan, serviceSpan),
      symbol: `${DEMO_PREFIX}.DemoService#toItem`,
      durUs: 2400,
      err: null
    } as XunjiEvent);
  }

  await sleep(4 + Math.random() * 12);

  const serviceDurUs = Number((process.hrtime.bigint() - serviceStart) / 1000n);
  push({
    ...env('call.exit', traceId, serviceSpan, controllerSpan),
    symbol: `${DEMO_PREFIX}.DemoService#search`,
    durUs: serviceDurUs,
    err: null
  } as XunjiEvent);

  const controllerDurUs = Number((process.hrtime.bigint() - controllerStart) / 1000n);
  push({
    ...env('call.exit', traceId, controllerSpan, entrySpan),
    symbol: `${DEMO_PREFIX}.DemoController#handle`,
    durUs: controllerDurUs,
    err: null
  } as XunjiEvent);

  store.ingest(events, Date.now());

  const body = JSON.stringify({
    query: q,
    total: filtered.length,
    items: pageItems,
    traceId,
    serverMs: Date.now() - t0
  });

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(body);
}

export function demoPageHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>循迹 · 演示</title>
<style>
  :root { --bg:#0b1020; --panel:#141c35; --line:#243052; --text:#dce6ff; --muted:#7d8bb3; --accent:#5eead4; }
  * { box-sizing: border-box; }
  body {
    margin:0; min-height:100vh; font:14px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif;
    background: radial-gradient(1000px 600px at 80% -10%, #1b2a55, var(--bg) 60%); color:var(--text);
  }
  .wrap { max-width: 980px; margin: 0 auto; padding: 34px 22px 80px; }
  .top { display:flex; align-items:flex-end; gap:14px; margin-bottom:18px; }
  .logo {
    width:44px;height:44px;border-radius:12px;background:linear-gradient(135deg,var(--accent),#60a5fa);
    display:grid;place-items:center;color:#06121f;font-weight:800;font-size:20px;
  }
  h1 { font-size:24px; margin:0; }
  .sub { color:var(--muted); font-size:12px; margin-top:2px; }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:14px; margin:14px 0; }
  .bar { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  input[type=text], input[type=number] {
    background:#0c1326; border:1px solid var(--line); color:var(--text); border-radius:9px;
    padding:9px 11px; outline:none; font-size:13px;
  }
  input[type=text] { width:260px; }
  input[type=number] { width:110px; }
  input:focus { border-color:#60a5fa; }
  label { display:flex; align-items:center; gap:6px; color:#b9c7ee; cursor:pointer; }
  .grid { display:grid; grid-template-columns:repeat(4,1fr); gap:12px; }
  @media (max-width:820px) { .grid { grid-template-columns:repeat(2,1fr); } }
  .card {
    background:linear-gradient(180deg,#172142,#121a31); border:1px solid var(--line);
    border-radius:12px; padding:13px; min-height:96px;
  }
  .card b { display:block; font-size:13px; line-height:1.35; min-height:36px; }
  .price { color:#fcd34d; font-weight:700; margin-top:6px; }
  .off { color:var(--accent); font-size:11px; }
  .pager { display:flex; gap:6px; margin-top:14px; flex-wrap:wrap; }
  .pager button {
    background:#16203d; color:#cfe0ff; border:1px solid var(--line); border-radius:8px;
    padding:6px 10px; cursor:pointer;
  }
  .pager button.on { background:linear-gradient(135deg,#1f6f68,#1e4d86); color:#eafffb; border-color:transparent; }
  .hint { color:var(--muted); font-size:11.5px; margin-top:10px; }
  .hint code { color:#9fb2e6; background:#0c1326; padding:1px 6px; border-radius:5px; }
  a { color:#7dd3fc; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="logo">循</div>
    <div>
      <h1>循迹 · 演示页</h1>
      <div class="sub">这里的每次点击 / 输入都会产生真实浏览器事件；服务端由守护进程模拟 Java Agent</div>
    </div>
    <div style="margin-left:auto"><a href="/">← 轨迹面板</a></div>
  </div>

  <div class="panel">
    <div class="bar">
      <input id="kw" type="text" placeholder="搜索游戏名，例如 赛博">
      <label><input id="discount" type="checkbox"> 只看折扣中</label>
      <label>最低价 <input id="minPrice" type="number" min="0" step="10" placeholder="0"></label>
      <span id="count" style="color:var(--muted);font-size:12px;margin-left:auto"></span>
    </div>
    <div class="grid" id="grid" style="margin-top:14px"></div>
    <div class="pager" id="pager"></div>
    <div class="hint">回到 <a href="/" target="_blank">轨迹面板</a>，能看到从「输入 / 点击」到 Service、Mapper、SQL 的完整路径。当前页面的探针通过 <code>/v1/probe.js</code> 注入。</div>
  </div>
</div>
<script src="/v1/probe.js"></script>
<script>
(function () {
  var state = { page: 1, size: 8, keyword: '', discount: false, minPrice: 0 };
  var timer = null;
  var grid = document.getElementById('grid');
  var pager = document.getElementById('pager');
  var count = document.getElementById('count');
  var kw = document.getElementById('kw');
  var discount = document.getElementById('discount');
  var minPrice = document.getElementById('minPrice');

  function qs() {
    var p = new URLSearchParams();
    p.set('page', state.page);
    p.set('size', state.size);
    if (state.keyword) p.set('keyword', state.keyword);
    if (state.discount) p.set('discount', '1');
    if (state.minPrice) p.set('minPrice', state.minPrice);
    return p.toString();
  }

  async function load() {
    var res = await fetch('/demo/api?' + qs());
    var data = await res.json();
    count.textContent = '共 ' + data.total + ' 条 · ' + data.serverMs + 'ms';
    grid.innerHTML = data.items.map(function (g) {
      return '<div class="card"><b>' + g.name + '</b>' +
        '<div class="price">¥' + g.price + '</div>' +
        '<div class="off">' + (g.discount < 1 ? '折扣 ' + Math.round(g.discount * 100) / 10 + ' 折' : '原价') + '</div></div>';
    }).join('');
    var pages = Math.max(1, Math.ceil(data.total / state.size));
    var html = '';
    for (var i = 1; i <= pages; i++) {
      html += '<button data-page="' + i + '" class="' + (i === state.page ? 'on' : '') + '">' + i + '</button>';
    }
    pager.innerHTML = html;
    Array.prototype.forEach.call(pager.querySelectorAll('button'), function (b) {
      b.addEventListener('click', function () {
        state.page = Number(b.getAttribute('data-page'));
        load();
      });
    });
  }

  kw.addEventListener('input', function () {
    state.keyword = kw.value.trim();
    state.page = 1;
    clearTimeout(timer);
    timer = setTimeout(load, 300);
  });
  discount.addEventListener('change', function () {
    state.discount = discount.checked;
    state.page = 1;
    load();
  });
  minPrice.addEventListener('change', function () {
    state.minPrice = Number(minPrice.value) || 0;
    state.page = 1;
    load();
  });

  load();
})();
</script>
</body>
</html>`;
}
