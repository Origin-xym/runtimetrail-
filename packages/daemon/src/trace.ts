/**
 * 路径重建：把一堆事件还原成「一次操作发生了什么」。
 *
 * 核心规则（协议 §5、§8）：
 *   - 调用树只按 parentSpanId 构建，不依赖 depth 计数
 *   - 同进程内按 seq 排序；跨进程兄弟节点用守护进程接收顺序兜底（不看 ts）
 *   - CGLIB 代理与目标方法归一为同一节点后合并
 *   - 折叠按 (symbol, parentSymbol) 分组，而不是连续重复
 */

import type {
  ProbeInfo,
  StepView,
  TraceAnchorView,
  TraceDetail,
  TraceNodeType,
  TraceNodeView,
  TraceStats,
  TraceSummary,
  TraceWarning,
  UserOpEvent,
  XunjiEvent
} from '@xunji/protocol';
import {
  describeOperation,
  foldForest,
  foldKeyForSymbol,
  isPseudoOnly,
  isPseudoOp,
  mapperStatementToSymbol,
  normalizeSymbol,
  pickAnchor,
  shortSymbol,
  summarizeComponent,
  summarizeTarget,
  traceTitle
} from '@xunji/protocol';

import type { StaticIndex } from './static-index.js';
import { eventRecvTs, type TraceRecord } from './store.js';

interface SpanNode {
  key: string;
  spanId: string;
  probeId: string;
  probe: ProbeInfo;
  parentSpanId: string | null;
  parentKey: string | null;
  type: TraceNodeType;
  events: XunjiEvent[];
  primary: XunjiEvent;
  order: number;
  recvTs: number;
  durUs?: number;
  error?: string | null;
  symbol?: string;
  args?: unknown[];
  argsTruncated?: boolean;
  thread?: string | null;
  callKind?: string;
  httpMethod?: string;
  httpUrl?: string;
  httpStatus?: number | null;
  entryMethod?: string;
  entryPath?: string;
  entryQuery?: string | null;
  dbSql?: string;
  dbParams?: unknown[] | null;
  dbMapper?: string | null;
  dbKind?: string | null;
  dbRowCount?: number | null;
  children: SpanNode[];
}

function nodeTypeOf(ev: XunjiEvent): TraceNodeType | null {
  switch (ev.type) {
    case 'user.op':
      return 'op';
    case 'http.request':
    case 'http.response':
      return 'http';
    case 'entry':
      return 'entry';
    case 'call.enter':
    case 'call.exit':
      return 'call';
    case 'db.exec':
      return 'db';
    default:
      return null;
  }
}

function spanKeyOf(ev: XunjiEvent): string {
  return `${ev.probe?.id || 'unknown'}\u0000${ev.spanId}`;
}

function preferPrimary(node: SpanNode, ev: XunjiEvent): boolean {
  const cur = node.primary;
  if (node.type === 'op') return (ev.seq || 0) >= (cur.seq || 0);
  if (node.type === 'call') return cur.type === 'call.exit' && ev.type === 'call.enter';
  if (node.type === 'http') return cur.type === 'http.response' && ev.type === 'http.request';
  return false;
}

function hydrate(node: SpanNode): void {
  node.events.sort((a, b) => (a.seq || 0) - (b.seq || 0));
  const primary = node.primary;

  node.parentSpanId =
    node.events.find((e) => e.parentSpanId)?.parentSpanId || null;
  node.order = primary.seq || 0;
  node.recvTs = Math.min(...node.events.map((e) => eventRecvTs(e)));

  if (node.type === 'call') {
    const enter = node.events.find((e) => e.type === 'call.enter');
    const exit = node.events.find((e) => e.type === 'call.exit');
    const base = enter || primary;
    node.symbol = normalizeSymbol(String(base.symbol || ''));
    node.args = Array.isArray(base.args) ? base.args : [];
    node.argsTruncated = Boolean(base.argsTruncated);
    node.thread = (base.thread as string | null | undefined) || null;
    node.callKind = String(base.callKind || 'method');
    node.durUs = typeof exit?.durUs === 'number' ? exit.durUs : undefined;
    node.error = (exit?.err as string | null | undefined) || null;
    return;
  }

  if (node.type === 'http') {
    const req = node.events.find((e) => e.type === 'http.request');
    const res = node.events.find((e) => e.type === 'http.response');
    if (req) {
      node.httpMethod = String(req.method || 'GET');
      node.httpUrl = String(req.url || '');
    }
    if (res) {
      node.httpStatus = typeof res.status === 'number' ? res.status : null;
      node.durUs = typeof res.durMs === 'number' ? res.durMs * 1000 : undefined;
      const err = res.error as string | undefined;
      if (err) node.error = err;
      else if (typeof res.status === 'number' && res.status >= 400) node.error = `HTTP ${res.status}`;
    }
    return;
  }

  if (node.type === 'entry') {
    node.entryMethod = String(primary.method || 'GET');
    node.entryPath = String(primary.path || '');
    node.entryQuery = (primary.query as string | null | undefined) || null;
    node.thread = (primary.thread as string | null | undefined) || null;
    return;
  }

  if (node.type === 'db') {
    node.dbSql = String(primary.sql || '');
    node.dbParams = Array.isArray(primary.params) ? primary.params : null;
    node.dbMapper = primary.mapperSymbol ? normalizeSymbol(String(primary.mapperSymbol)) : null;
    node.dbKind = (primary.dbKind as string | null | undefined) || null;
    node.dbRowCount = typeof primary.rowCount === 'number' ? primary.rowCount : null;
    node.durUs = typeof primary.durUs === 'number' ? primary.durUs : undefined;
    return;
  }
}

function buildNodes(record: TraceRecord): Map<string, SpanNode> {
  const nodes = new Map<string, SpanNode>();

  for (const ev of record.events) {
    if (ev.type === 'user.op' && isPseudoOp(ev)) continue;
    const type = nodeTypeOf(ev);
    if (!type) continue;
    const key = spanKeyOf(ev);
    let node = nodes.get(key);
    if (!node) {
      node = {
        key,
        spanId: ev.spanId,
        probeId: ev.probe?.id || 'unknown',
        probe: ev.probe,
        parentSpanId: ev.parentSpanId || null,
        parentKey: null,
        type,
        events: [],
        primary: ev,
        order: ev.seq || 0,
        recvTs: eventRecvTs(ev),
        children: []
      };
      nodes.set(key, node);
    }
    node.events.push(ev);
    if (!node.parentSpanId && ev.parentSpanId) node.parentSpanId = ev.parentSpanId;
    if (preferPrimary(node, ev)) node.primary = ev;
  }

  for (const node of nodes.values()) hydrate(node);

  // 按 spanId 建反向索引，支持跨进程父子（浏览器 span -> JVM entry）
  const bySpanId = new Map<string, SpanNode[]>();
  for (const node of nodes.values()) {
    const list = bySpanId.get(node.spanId);
    if (list) list.push(node);
    else bySpanId.set(node.spanId, [node]);
  }

  const findParent = (spanId: string | null, probeId: string, selfKey: string): SpanNode | null => {
    if (!spanId) return null;
    const candidates = (bySpanId.get(spanId) || []).filter((n) => n.key !== selfKey);
    if (candidates.length === 0) return null;
    const sameProbe = candidates.find((n) => n.probeId === probeId);
    if (sameProbe) return sameProbe;
    if (candidates.length === 1) return candidates[0];
    // 跨进程时优先 http span（entry 的父）或 op span
    return candidates.find((n) => n.type === 'http') || candidates.find((n) => n.type === 'op') || candidates[0];
  };

  for (const node of nodes.values()) {
    if (!node.parentSpanId) continue;
    const parent = findParent(node.parentSpanId, node.probeId, node.key);
    if (parent) node.parentKey = parent.key;
  }

  inferParents(record, nodes);

  // db.exec 没有父 span 时，挂到同 mapper 符号的调用节点下
  for (const node of nodes.values()) {
    if (node.type !== 'db' || node.parentKey || !node.dbMapper) continue;
    let best: SpanNode | null = null;
    for (const candidate of nodes.values()) {
      if (candidate.type !== 'call' || candidate.symbol !== node.dbMapper) continue;
      if (!best || candidate.recvTs >= best.recvTs) best = candidate;
    }
    if (best && best.key !== node.key) node.parentKey = best.key;
  }

  return nodes;
}

/** 旧探针 / 缺 parentSpanId 时，用每探针的调用栈兜底 */
function inferParents(record: TraceRecord, nodes: Map<string, SpanNode>): void {
  const byProbe = new Map<string, XunjiEvent[]>();
  for (const ev of record.events) {
    const id = ev.probe?.id || 'unknown';
    const list = byProbe.get(id);
    if (list) list.push(ev);
    else byProbe.set(id, [ev]);
  }

  for (const [probeId, events] of byProbe) {
    events.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    const stack: SpanNode[] = [];
    for (const ev of events) {
      const node = nodes.get(spanKeyOf(ev));
      if (!node) continue;
      if (ev.type === 'call.enter') {
        if (!node.parentKey && stack.length > 0) {
          node.parentKey = stack[stack.length - 1].key;
        }
        stack.push(node);
      } else if (ev.type === 'call.exit') {
        while (stack.length > 0 && stack[stack.length - 1].spanId !== ev.spanId) stack.pop();
        if (stack.length > 0) stack.pop();
      } else if (ev.type === 'db.exec') {
        if (!node.parentKey && stack.length > 0) {
          node.parentKey = stack[stack.length - 1].key;
        }
      } else if (ev.type === 'http.request' && !node.parentKey) {
        // 浏览器里 http 请求的父级通常是最近一次 user.op
        let latest: SpanNode | null = null;
        for (const candidate of nodes.values()) {
          if (candidate.probeId !== probeId || candidate.type !== 'op') continue;
          if (candidate.order > node.order) continue;
          if (node.recvTs - candidate.recvTs > 15000) continue;
          if (!latest || candidate.order > latest.order) latest = candidate;
        }
        if (latest && latest.key !== node.key) node.parentKey = latest.key;
      }
    }
  }
}

function compareNodes(a: SpanNode, b: SpanNode): number {
  if (a.probeId === b.probeId) {
    if (a.order !== b.order) return a.order - b.order;
    return a.recvTs - b.recvTs;
  }
  return a.recvTs - b.recvTs;
}

function attachChildren(nodes: Map<string, SpanNode>): { roots: SpanNode[]; orphans: number } {
  const roots: SpanNode[] = [];
  let orphans = 0;

  const hasCycle = (node: SpanNode, parent: SpanNode): boolean => {
    let cur: SpanNode | null = parent;
    let guard = 0;
    while (cur && guard++ < 64) {
      if (cur.key === node.key) return true;
      cur = cur.parentKey ? nodes.get(cur.parentKey) || null : null;
    }
    return false;
  };

  for (const node of nodes.values()) {
    const parent = node.parentKey ? nodes.get(node.parentKey) : null;
    if (!parent || parent.key === node.key || hasCycle(node, parent)) {
      if (node.parentSpanId) orphans += 1;
      roots.push(node);
    } else {
      parent.children.push(node);
    }
  }

  for (const node of nodes.values()) node.children.sort(compareNodes);
  roots.sort(compareNodes);
  return { roots, orphans };
}

/** CGLIB 代理方法调用目标方法：父子同符号时合并，避免一个方法出现两层 */
function collapseDuplicateSymbols(node: SpanNode): void {
  for (const child of node.children) collapseDuplicateSymbols(child);
  const kept: SpanNode[] = [];
  for (const child of node.children) {
    if (node.type === 'call' && child.type === 'call' && child.symbol && child.symbol === node.symbol) {
      kept.push(...child.children);
      if ((child.durUs || 0) > (node.durUs || 0)) node.durUs = child.durUs;
      if (child.error) node.error = node.error || child.error;
      continue;
    }
    kept.push(child);
  }
  node.children = kept;
}

function sortTree(node: SpanNode): void {
  node.children.sort(compareNodes);
  for (const child of node.children) sortTree(child);
}

function nodeMeta(node: SpanNode): Record<string, unknown> {
  switch (node.type) {
    case 'op': {
      const ev = node.primary as UserOpEvent;
      return {
        kind: ev.kind,
        title: describeOperation(ev),
        page: ev.page || null,
        navigation: ev.navigation || null,
        target: summarizeTarget(ev.target),
        component: summarizeComponent(ev.component)
      };
    }
    case 'http':
      return {
        method: node.httpMethod || 'GET',
        url: node.httpUrl || '',
        status: node.httpStatus ?? null,
        durMs: node.durUs != null ? Math.round(node.durUs / 100) / 10 : null
      };
    case 'entry':
      return {
        method: node.entryMethod || 'GET',
        path: node.entryPath || '',
        query: node.entryQuery || null,
        thread: node.thread || null
      };
    case 'call':
      return {
        symbol: node.symbol || '',
        shortSymbol: node.symbol ? shortSymbol(node.symbol) : '',
        args: node.args || [],
        argsTruncated: Boolean(node.argsTruncated),
        callKind: node.callKind || 'method',
        thread: node.thread || null
      };
    case 'db':
      return {
        symbol: node.dbMapper || '',
        sql: node.dbSql || '',
        params: node.dbParams || null,
        rowCount: node.dbRowCount ?? null,
        dbKind: node.dbKind || null
      };
    default:
      return {};
  }
}

function toFoldable(node: SpanNode, index: number): import('@xunji/protocol').FoldableNode {
  const foldable = node.type === 'call' || node.type === 'db';
  let foldKey: string | undefined;
  if (node.type === 'call' && node.symbol) {
    foldKey = foldKeyForSymbol(node.symbol);
  } else if (node.type === 'db') {
    foldKey = `db:${node.dbMapper || ''}:${node.dbSql || ''}`;
  }

  return {
    id: node.key,
    type: node.type,
    foldKey,
    foldable,
    order: index,
    durUs: node.durUs,
    error: node.error,
    meta: nodeMeta(node),
    children: node.children.map((child, i) => toFoldable(child, i))
  };
}

function urlShort(url: string): string {
  try {
    const u = new URL(url, 'http://local');
    return (u.pathname + u.search).slice(0, 100);
  } catch {
    return url.slice(0, 100);
  }
}

function nodeTitle(node: import('@xunji/protocol').FoldedNode): { title: string; subtitle: string | null } {
  const meta = node.meta;
  switch (node.type) {
    case 'op':
      return { title: String(meta.title || '页面操作'), subtitle: String(meta.page || '') || null };
    case 'http': {
      const status = meta.status != null ? ` ${meta.status}` : '';
      return {
        title: `${meta.method || 'GET'} ${urlShort(String(meta.url || ''))}`,
        subtitle: status.trim() || null
      };
    }
    case 'entry':
      return {
        title: `到达 ${meta.method || 'GET'} ${meta.path || ''}`,
        subtitle: meta.query ? String(meta.query) : null
      };
    case 'call': {
      const args = Array.isArray(meta.args) ? meta.args : [];
      return {
        title: String(meta.shortSymbol || meta.symbol || '调用'),
        subtitle: args.length > 0 ? args.map((a) => String(a)).join(', ').slice(0, 100) : null
      };
    }
    case 'db': {
      const sql = String(meta.sql || '').replace(/\s+/g, ' ').trim();
      return {
        title: meta.symbol ? shortSymbol(String(meta.symbol)) : 'SQL',
        subtitle: sql.slice(0, 120) || null
      };
    }
    default:
      return { title: node.type, subtitle: null };
  }
}

interface ResolvedLocation {
  file: string;
  line: number;
  endLine?: number;
  kind?: 'method' | 'class';
}

async function resolveNodeLocation(
  node: import('@xunji/protocol').FoldedNode,
  index: StaticIndex | null
): Promise<ResolvedLocation | null> {
  if (!index) return null;
  const meta = node.meta;

  if (node.type === 'call') {
    const symbol = String(meta.symbol || '');
    return symbol ? index.resolveSymbol(symbol) : null;
  }
  if (node.type === 'db') {
    const symbol = String(meta.symbol || '');
    return symbol ? index.resolveSymbol(symbol) : null;
  }
  if (node.type === 'op') {
    const component = (meta.component || {}) as { file?: string | null; name?: string | null; handler?: string | null };
    const target = (meta.target || {}) as { label?: string | null; text?: string | null; value?: string | null };
    if (component.file) {
      const handler = await index.resolveHandler(component.file, component.handler || null);
      if (handler) return handler;
      const emit = await index.resolveEmit(component.file, target.label || target.text || null);
      if (emit) return emit;
      return { file: component.file, line: 1 };
    }
    if (component.name) {
      const loc = index.resolveComponent(component.name);
      if (loc) return loc;
    }
  }
  return null;
}

async function resolveLocations(
  roots: import('@xunji/protocol').FoldedNode[],
  index: StaticIndex | null
): Promise<Map<string, ResolvedLocation>> {
  const out = new Map<string, ResolvedLocation>();
  if (!index) return out;

  const visit = async (nodes: import('@xunji/protocol').FoldedNode[]): Promise<void> => {
    for (const node of nodes) {
      if (node.type === 'call' || node.type === 'db' || node.type === 'op') {
        const loc = await resolveNodeLocation(node, index);
        if (loc) out.set(node.id, loc);
      }
      await visit(node.children);
    }
  };

  await visit(roots);
  return out;
}

function toView(
  node: import('@xunji/protocol').FoldedNode,
  locations: Map<string, ResolvedLocation>
): TraceNodeView {
  const { title, subtitle } = nodeTitle(node);
  const loc = locations.get(node.id) || null;
  const baseMeta = node.meta;
  const meta = loc?.kind === 'class' && (node.type === 'call' || node.type === 'db')
    ? { ...baseMeta, sourceNote: '继承方法：已定位到接口/类声明' }
    : baseMeta;
  return {
    id: node.id,
    type: node.type as TraceNodeType,
    title,
    subtitle,
    symbol: node.type === 'call' || node.type === 'db' ? String(meta.symbol || '') : null,
    count: node.count,
    durUs: node.durUs,
    durUsTotal: node.durUsTotal,
    durUsMax: node.durUsMax,
    errorCount: node.errorCount,
    file: loc?.file || null,
    line: loc?.line || null,
    endLine: loc?.endLine || null,
    statusCode: node.type === 'http' && typeof meta.status === 'number' ? meta.status : null,
    sql: node.type === 'db' ? String(meta.sql || '') : null,
    params: node.type === 'db' ? ((meta.params as unknown[] | null) || null) : null,
    meta,
    children: node.children.map((child) => toView(child, locations))
  };
}

function flattenSteps(roots: TraceNodeView[]): StepView[] {
  const steps: StepView[] = [];
  const walk = (nodes: TraceNodeView[], depth: number): void => {
    for (const node of nodes) {
      steps.push({
        index: steps.length,
        depth,
        nodeType: node.type,
        spanId: node.id,
        title: node.title,
        subtitle: node.subtitle || null,
        symbol: node.symbol || null,
        count: node.count,
        durUs: node.durUs,
        durUsMax: node.durUsMax,
        errorCount: node.errorCount,
        file: node.file || null,
        line: node.line || null,
        endLine: node.endLine ?? null,
        statusCode: node.statusCode ?? null,
        sql: node.sql || null,
        params: node.params || null,
        meta: node.meta,
        hasChildren: node.children.length > 0
      });
      walk(node.children, depth + 1);
    }
  };
  walk(roots, 0);
  return steps;
}

function countFolded(roots: import('@xunji/protocol').FoldedNode[]): number {
  let n = 0;
  const walk = (nodes: import('@xunji/protocol').FoldedNode[]): void => {
    for (const node of nodes) {
      n += 1;
      walk(node.children);
    }
  };
  walk(roots);
  return n;
}

function countErrorsRaw(nodes: SpanNode[]): number {
  let n = 0;
  const walk = (list: SpanNode[]): void => {
    for (const node of list) {
      if (node.error) n += 1;
      walk(node.children);
    }
  };
  walk(nodes);
  return n;
}

function summaryFrom(
  record: TraceRecord,
  anchor: UserOpEvent | null,
  rootNodes: SpanNode[],
  stats: TraceStats
): TraceSummary {
  const entry = record.events.find((e) => e.type === 'entry');
  const http = record.events.find((e) => e.type === 'http.request');
  const hasBrowserProbe = record.events.some((e) => e.probe?.lang === 'js');

  let fallback = '执行轨迹';
  if (entry) {
    fallback = `服务端请求 ${String(entry.method || 'GET')} ${String(entry.path || '')}`;
  } else if (http) {
    fallback = `请求 ${String(http.method || 'GET')} ${urlShort(String(http.url || ''))}`;
  } else {
    // 没有浏览器锚点的后端 / Python 轨迹：用第一个调用节点当标题
    let rootSymbol: string | null = null;
    const find = (nodes: SpanNode[]): void => {
      for (const node of nodes) {
        if (rootSymbol) return;
        if (node.type === 'call' && node.symbol) {
          rootSymbol = node.symbol;
          return;
        }
        find(node.children);
      }
    };
    find(rootNodes);
    if (rootSymbol) {
      fallback = `执行 ${shortSymbol(rootSymbol)}`;
    }
  }

  const errorCount = countErrorsRaw(rootNodes);
  const status =
    errorCount > 0 ? 'error' : (!anchor && hasBrowserProbe) || record.truncated ? 'warn' : 'ok';
  const page = anchor?.page || null;

  return {
    id: record.id,
    title: traceTitle(anchor, fallback),
    kind: anchor?.kind || 'server',
    page,
    startedAt: anchor?.ts || record.firstTs || record.createdAt,
    durationMs: Math.max(0, record.lastAt - record.createdAt),
    eventCount: record.events.length,
    stepCount: stats.stepCount,
    rawCallCount: stats.rawCallCount,
    errorCount,
    probes: [...record.probes],
    hasAnchor: Boolean(anchor),
    truncated: record.truncated,
    status,
    url: page
  };
}

export async function buildTrace(
  record: TraceRecord,
  index: StaticIndex | null,
  withSource = true
): Promise<TraceDetail> {
  if (withSource && record.viewCache && record.viewCache.version === record.version) {
    return record.viewCache.detail;
  }
  if (!withSource && record.summaryCache && record.summaryCache.version === record.version) {
    // 只有摘要缓存时不返回 detail；仍然继续构建，调用方只取 summary
  }

  const nodes = buildNodes(record);
  const { roots, orphans } = attachChildren(nodes);
  for (const root of roots) {
    collapseDuplicateSymbols(root);
    sortTree(root);
  }

  const sortedRoots = [...roots].sort(compareNodes);
  const foldableRoots = sortedRoots.map((node, i) => toFoldable(node, i));
  const folded = foldForest(foldableRoots);

  const spanCount = nodes.size;
  const rawCallCount = [...nodes.values()].filter((n) => n.type === 'call').length;
  const symbols = new Set<string>();
  for (const node of nodes.values()) {
    if (node.type === 'call' && node.symbol) symbols.add(node.symbol);
    if (node.type === 'db' && node.dbMapper) symbols.add(node.dbMapper);
  }

  const stepCount = countFolded(folded);
  const errorCount = countErrorsRaw(roots);
  const stats: TraceStats = {
    eventCount: record.events.length,
    spanCount,
    stepCount,
    rawCallCount,
    uniqueSymbolCount: symbols.size,
    errorCount,
    reduction: spanCount > 0 ? Math.max(0, 1 - stepCount / spanCount) : 0
  };

  const anchor = pickAnchor(record.events);
  const warnings: TraceWarning[] = [];
  const hasBrowserProbe = record.events.some((e) => e.probe?.lang === 'js');

  if (isPseudoOnly(record.events)) {
    warnings.push({ code: 'PSEUDO_ONLY', message: '这次 trace 只有伪操作（值未变化的 change）' });
  }
  if (!anchor && hasBrowserProbe) {
    warnings.push({ code: 'NO_ANCHOR', message: '没有浏览器操作锚点，可能是服务端主动请求或探针未注入' });
  }
  if (record.truncated) {
    warnings.push({
      code: 'TRUNCATED',
      message: `事件数超过 ${record.events.length + record.dropped}，已按协议丢弃高深度调用`
    });
  }
  if (errorCount > 0) {
    warnings.push({ code: 'ERRORS', message: `执行过程中有 ${errorCount} 个错误` });
  }
  if (orphans > 0) {
    warnings.push({ code: 'ORPHAN_SPANS', message: `${orphans} 个 span 的父节点缺失，已作为根节点展示` });
  }

  const locations = withSource ? await resolveLocations(folded, index) : new Map<string, ResolvedLocation>();
  const viewRoots = folded.map((node) => toView(node, locations));
  const steps = flattenSteps(viewRoots);

  let indexHit = 0;
  let indexMiss = 0;
  if (withSource) {
    const walk = (list: TraceNodeView[]): void => {
      for (const node of list) {
        if (node.type === 'call' || node.type === 'db' || (node.type === 'op' && node.meta.component)) {
          if (node.file) indexHit += 1;
          else indexMiss += 1;
        }
        walk(node.children);
      }
    };
    walk(viewRoots);
    if (indexMiss > 0) {
      warnings.push({ code: 'NO_SOURCE', message: `${indexMiss} 个节点没有定位到源码` });
    }
  }

  const anchorView: TraceAnchorView | null = anchor
    ? {
        kind: anchor.kind,
        title: describeOperation(anchor),
        page: anchor.page || null,
        navigation: anchor.navigation || null,
        target: summarizeTarget(anchor.target),
        component: summarizeComponent(anchor.component)
      }
    : null;

  const probesMap = new Map<string, ProbeInfo>();
  for (const ev of record.events) {
    if (ev.probe?.id && !probesMap.has(ev.probe.id)) probesMap.set(ev.probe.id, ev.probe);
  }

  const detail: TraceDetail = {
    summary: summaryFrom(record, anchor, roots, stats),
    anchor: anchorView,
    roots: viewRoots,
    steps,
    warnings,
    stats,
    probes: [...probesMap.values()],
    indexHit,
    indexMiss
  };

  if (withSource) {
    record.viewCache = { version: record.version, detail };
  } else {
    record.summaryCache = { version: record.version, summary: detail.summary };
  }
  return detail;
}

export function buildSummarySync(record: TraceRecord): TraceSummary {
  if (record.summaryCache && record.summaryCache.version === record.version) {
    return record.summaryCache.summary;
  }
  // 摘要需要折叠后的节点数；同步构建一棵轻量树
  const nodes = buildNodes(record);
  const { roots } = attachChildren(nodes);
  for (const root of roots) {
    collapseDuplicateSymbols(root);
    sortTree(root);
  }
  const sorted = [...roots].sort(compareNodes);
  const folded = foldForest(sorted.map((node, i) => toFoldable(node, i)));
  const stepCount = countFolded(folded);
  const spanCount = nodes.size;
  const rawCallCount = [...nodes.values()].filter((n) => n.type === 'call').length;
  const symbols = new Set<string>();
  for (const node of nodes.values()) {
    if (node.type === 'call' && node.symbol) symbols.add(node.symbol);
    if (node.type === 'db' && node.dbMapper) symbols.add(node.dbMapper);
  }
  const anchor = pickAnchor(record.events);
  const stats: TraceStats = {
    eventCount: record.events.length,
    spanCount,
    stepCount,
    rawCallCount,
    uniqueSymbolCount: symbols.size,
    errorCount: countErrorsRaw(roots),
    reduction: spanCount > 0 ? Math.max(0, 1 - stepCount / spanCount) : 0
  };
  const summary = summaryFrom(record, anchor, roots, stats);
  record.summaryCache = { version: record.version, summary };
  return summary;
}

/** 无信息量的 trace：只有伪操作 / 页面加载，且没有任何请求或调用 */
export function isNoiseTrace(record: TraceRecord, summary: TraceSummary): boolean {
  if (isPseudoOnly(record.events)) return true;
  if (record.events.length <= 1) return true;

  const hasHttpRequest = record.events.some((e) => e.type === 'http.request');
  const ops = record.events.filter(
    (e): e is UserOpEvent => e.type === 'user.op' && !isPseudoOp(e)
  );
  const meaningful = record.events.some((e) =>
    ['entry', 'http.request', 'call.enter', 'db.exec'].includes(e.type)
  );

  // 后台定时任务 / 服务端主动请求：没有任何用户操作，也没有前端请求
  if (ops.length === 0 && !hasHttpRequest) return true;

  // 孤立的输入、切换：用户打字但没触发任何请求或后端调用
  const onlyTyping = ops.length > 0 && ops.every((op) => op.kind === 'input' || op.kind === 'change');
  if (onlyTyping && !meaningful) return true;

  return false;
}

export { mapperStatementToSymbol };
