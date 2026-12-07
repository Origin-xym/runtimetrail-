/**
 * 守护进程 HTTP 服务。
 *
 * 只监听 127.0.0.1:9527：
 *   POST /v1/events                 探针批量上报
 *   GET  /v1/probe.js               下发浏览器探针
 *   GET  /v1/traces                 操作列表
 *   GET  /v1/traces/:id             重建后的路径
 *   GET  /v1/traces/:id/events      原始事件（分页）
 *   POST /v1/traces/:id/export      导出 JSONL
 *   DELETE /v1/traces               清空
 *   GET  /v1/status                 健康 / 探针 / 索引状态
 *   POST /v1/index/refresh          重建静态索引
 *   POST /v1/workspace              设置源码根目录
 *   GET  /v1/resolve?symbol=...     符号 -> 文件行号
 *   GET  /                          调试面板
 *   GET  /demo                      内置演示页
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { DaemonStatus, TraceDetail, TraceListResponse, XunjiEvent } from '@xunji/protocol';
import {
  MAX_EVENT_BYTES,
  PROTOCOL_VERSION,
  XUNJI_VERSION,
  eventBytes,
  validateEvent
} from '@xunji/protocol';

import { dashboardHtml } from './dashboard.js';
import { demoHello, demoPageHtml, handleDemoApi } from './demo.js';
import { StaticIndex } from './static-index.js';
import { TraceStore } from './store.js';
import { buildSummarySync, buildTrace, isNoiseTrace } from './trace.js';
import { clamp } from './util.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_BATCH = 5000;

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message?: string) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(
    private capacity: number,
    private refillPerSec: number
  ) {
    this.tokens = capacity;
    this.last = Date.now();
  }

  take(n: number): boolean {
    const now = Date.now();
    const elapsed = (now - this.last) / 1000;
    this.last = now;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

export interface DaemonOptions {
  host?: string;
  port?: number;
  workspaceRoots?: string[];
  probePath?: string;
  maxEventsPerTrace?: number;
  maxEventsGlobal?: number;
  rateLimitPerSec?: number;
  rateLimitBurst?: number;
  log?: (message: string) => void;
}

export interface DaemonAddress {
  host: string;
  port: number;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function sendText(res: ServerResponse, status: number, text: string, type = 'text/plain; charset=utf-8'): void {
  res.statusCode = status;
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  res.end(text);
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new HttpError(413, 'body_too_large', `请求体超过 ${limit} 字节`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class Daemon {
  host: string;
  port: number;
  readonly store: TraceStore;
  readonly index: StaticIndex;
  readonly startedAt = Date.now();

  private server: http.Server | null = null;
  private probePath: string;
  private demoRoot: string;
  private limiter: TokenBucket;
  private log: (message: string) => void;
  private listening = false;

  constructor(options: DaemonOptions = {}) {
    this.host = options.host || '127.0.0.1';
    this.port = options.port ?? 9527;
    this.log = options.log || ((m) => console.log(m));
    this.store = new TraceStore({
      maxPerTrace: options.maxEventsPerTrace,
      maxGlobal: options.maxEventsGlobal
    });
    this.limiter = new TokenBucket(
      options.rateLimitBurst || Math.max(20_000, (options.rateLimitPerSec || 20_000) * 2),
      options.rateLimitPerSec || 20_000
    );

    const here = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(here, '../../..');
    // 打包后 daemon 在 resources/daemon，探针在同级 resources/probe-web；
    // 开发时这里不存在，回退到仓库的 packages/probe-web。
    const packagedProbe = path.resolve(here, '..', 'probe-web', 'probe.js');
    const repoProbe = path.join(repoRoot, 'packages', 'probe-web', 'probe.js');
    this.probePath = options.probePath || (fs.existsSync(packagedProbe) ? packagedProbe : repoProbe);
    this.demoRoot = path.resolve(here, '..', 'demo', 'sources');

    const roots = (options.workspaceRoots || []).map((r) => path.resolve(r));
    if (this.demoRoot) roots.push(this.demoRoot);
    this.index = new StaticIndex(roots);
  }

  async start(): Promise<DaemonAddress> {
    if (this.listening) return { host: this.host, port: this.port };

    try {
      await fsp.access(this.demoRoot);
    } catch {
      this.demoRoot = '';
    }

    const t0 = Date.now();
    try {
      const stats = await this.index.rebuild();
      this.log(
        `[xunji] 静态索引完成：${stats.files} 文件，${stats.javaSymbols} 个方法，${stats.components} 个组件（${Date.now() - t0}ms）`
      );
    } catch (err) {
      this.log(`[xunji] 静态索引失败：${String(err)}`);
    }

    demoHello(this.store);

    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (res.writableEnded) return;
        if (err instanceof HttpError) {
          sendJson(res, err.status, { error: err.code, message: err.message });
        } else {
          this.log(`[xunji] 请求失败 ${req.method} ${req.url} : ${String(err)}`);
          sendJson(res, 500, { error: 'internal_error', message: String(err) });
        }
      });
    });

    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });

    const address = server.address();
    if (address && typeof address === 'object') this.port = address.port;
    this.listening = true;
    this.log(`[xunji] 守护进程已启动 http://${this.host}:${this.port}`);
    return { host: this.host, port: this.port };
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.listening = false;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get isListening(): boolean {
    return this.listening;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', `http://${this.host}:${this.port}`);
    const pathname = url.pathname;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'content-type,x-xunji-trace-id,x-xunji-span-id,x-trace-id,x-xunji-batch'
    );
    res.setHeader('Access-Control-Expose-Headers', 'x-xunji-accepted,x-xunji-invalid,x-xunji-dropped');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
      sendText(res, 200, dashboardHtml(XUNJI_VERSION), 'text/html; charset=utf-8');
      return;
    }

    if (pathname === '/demo' || pathname === '/demo/') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
      sendText(res, 200, demoPageHtml(), 'text/html; charset=utf-8');
      return;
    }

    if (pathname === '/demo/api') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
      await handleDemoApi(req, res, this.store, url);
      return;
    }

    if (pathname === '/favicon.ico') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (pathname === '/v1/health') {
      sendJson(res, 200, { ok: true, product: 'xunji', version: XUNJI_VERSION });
      return;
    }

    if (pathname === '/v1/status') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
      const stats = this.store.stats();
      const status: DaemonStatus = {
        ok: true,
        product: 'xunji',
        version: XUNJI_VERSION,
        pid: process.pid,
        port: this.port,
        startedAt: this.startedAt,
        uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
        traceCount: stats.traceCount,
        eventCount: stats.eventCount,
        droppedEvents: stats.droppedEvents,
        truncatedTraces: stats.truncatedTraces,
        probes: this.store.probeStatuses(),
        index: this.index.status(),
        limits: {
          maxEventsPerTrace: this.store.maxPerTrace,
          maxEventsGlobal: this.store.maxGlobal,
          maxEventBytes: MAX_EVENT_BYTES
        }
      };
      sendJson(res, 200, status);
      return;
    }

    if (pathname === '/v1/probe.js') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
      let source: string;
      try {
        source = await fsp.readFile(this.probePath, 'utf8');
      } catch (err) {
        throw new HttpError(500, 'probe_not_found', `读不到探针脚本 ${this.probePath}: ${String(err)}`);
      }
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 200;
      res.end(source);
      return;
    }

    if (pathname === '/v1/events') {
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
      await this.handleEvents(req, res);
      return;
    }

    if (pathname === '/v1/traces' || pathname === '/v1/traces/') {
      if (method === 'GET') {
        this.handleTraceList(res, url);
        return;
      }
      if (method === 'DELETE') {
        const cleared = this.store.clear();
        sendJson(res, 200, { cleared });
        return;
      }
      throw new HttpError(405, 'method_not_allowed');
    }

    const traceMatch = /^\/v1\/traces\/([^/]+)(?:\/(events|export))?\/?$/.exec(pathname);
    if (traceMatch) {
      const traceId = decodeURIComponent(traceMatch[1]);
      const sub = traceMatch[2];
      if (sub === 'events') {
        if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
        this.handleTraceEvents(res, traceId, url);
        return;
      }
      if (sub === 'export') {
        if (method !== 'POST' && method !== 'GET') throw new HttpError(405, 'method_not_allowed');
        await this.handleExport(res, traceId);
        return;
      }
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
      await this.handleTraceDetail(res, traceId, url);
      return;
    }

    if (pathname === '/v1/index/refresh') {
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
      const stats = await this.index.rebuild();
      sendJson(res, 200, { ok: true, index: stats });
      return;
    }

    if (pathname === '/v1/workspace') {
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
      await this.handleWorkspace(req, res);
      return;
    }

    if (pathname === '/v1/resolve') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
      const symbol = url.searchParams.get('symbol') || '';
      sendJson(res, 200, {
        symbol,
        location: symbol ? this.index.resolveSymbol(symbol) : null
      });
      return;
    }

    throw new HttpError(404, 'not_found');
  }

  private async handleEvents(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const text = await readBody(req, MAX_BODY_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HttpError(400, 'invalid_json');
    }
    if (!Array.isArray(parsed)) throw new HttpError(400, 'expect_array');
    if (parsed.length > MAX_BATCH) throw new HttpError(413, 'batch_too_large');

    const valid: XunjiEvent[] = [];
    let invalid = 0;
    let oversized = 0;

    for (const item of parsed) {
      const result = validateEvent(item);
      if (!result.ok) {
        invalid += 1;
        continue;
      }
      if (eventBytes(item) > MAX_EVENT_BYTES) {
        oversized += 1;
        continue;
      }
      valid.push(item as XunjiEvent);
    }

    if (valid.length === 0) {
      throw new HttpError(400, 'no_valid_events', `invalid=${invalid}, oversized=${oversized}`);
    }

    if (!this.limiter.take(valid.length)) {
      res.setHeader('Retry-After', '1');
      sendJson(res, 429, { error: 'rate_limited', message: '探针应退避后重试' });
      return;
    }

    const result = this.store.ingest(valid, Date.now());
    res.setHeader('X-Xunji-Accepted', String(result.accepted));
    res.setHeader('X-Xunji-Invalid', String(invalid + oversized + result.invalid));
    res.setHeader('X-Xunji-Dropped', String(result.dropped));
    res.statusCode = 204;
    res.end();
  }

  private handleTraceList(res: ServerResponse, url: URL): void {
    const limit = clamp(Number(url.searchParams.get('limit') || '50') || 50, 1, 200);
    const query = (url.searchParams.get('q') || '').trim().toLowerCase();
    const hideNoise = url.searchParams.get('hidePseudo') !== '0';

    const pairs = this.store.records().map((record) => ({
      record,
      summary: buildSummarySync(record)
    }));

    let hiddenPseudo = 0;
    const visible = pairs.filter(({ record, summary }) => {
      if (hideNoise && isNoiseTrace(record, summary)) {
        hiddenPseudo += 1;
        return false;
      }
      if (query) {
        const hay = `${summary.title} ${summary.page || ''} ${summary.probes.join(' ')}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    visible.sort((a, b) => b.summary.startedAt - a.summary.startedAt);
    const stats = this.store.stats();
    const body: TraceListResponse = {
      traces: visible.slice(0, limit).map((p) => p.summary),
      total: visible.length,
      hiddenPseudo,
      generatedAt: Date.now(),
      stats: {
        eventCount: stats.eventCount,
        traceCount: stats.traceCount,
        droppedEvents: stats.droppedEvents
      }
    };
    sendJson(res, 200, body);
  }

  private async handleTraceDetail(res: ServerResponse, traceId: string, url: URL): Promise<void> {
    const record = this.store.get(traceId);
    if (!record) throw new HttpError(404, 'trace_not_found');
    const withSource = url.searchParams.get('source') !== '0';
    const detail = await buildTrace(record, withSource ? this.index : null, withSource);
    if (url.searchParams.get('raw') === '1') {
      sendJson(res, 200, { ...detail, events: record.events });
      return;
    }
    sendJson(res, 200, detail satisfies TraceDetail);
  }

  private handleTraceEvents(res: ServerResponse, traceId: string, url: URL): void {
    const record = this.store.get(traceId);
    if (!record) throw new HttpError(404, 'trace_not_found');
    const offset = clamp(Number(url.searchParams.get('offset') || '0') || 0, 0, record.events.length);
    const limit = clamp(Number(url.searchParams.get('limit') || '200') || 200, 1, 2000);
    sendJson(res, 200, {
      traceId,
      total: record.events.length,
      offset,
      limit,
      events: record.events.slice(offset, offset + limit)
    });
  }

  private async handleExport(res: ServerResponse, traceId: string): Promise<void> {
    const record = this.store.get(traceId);
    if (!record) throw new HttpError(404, 'trace_not_found');
    const body = record.events.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="xunji-${traceId}.jsonl"`);
    res.end(body);
  }

  private async handleWorkspace(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const text = await readBody(req, 1024 * 1024);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HttpError(400, 'invalid_json');
    }
    const rawRoots = (parsed as { roots?: unknown }).roots;
    if (!Array.isArray(rawRoots) || rawRoots.some((r) => typeof r !== 'string')) {
      throw new HttpError(400, 'expect_roots_array');
    }

    const roots: string[] = [];
    for (const raw of rawRoots as string[]) {
      if (!raw.trim()) continue;
      const abs = path.resolve(raw);
      try {
        const stat = await fsp.stat(abs);
        if (stat.isDirectory()) roots.push(abs);
      } catch {
        // 不存在的根目录静默跳过，返回里会体现
      }
    }
    if (roots.length === 0) throw new HttpError(400, 'no_valid_roots');

    const all = this.demoRoot ? [...roots, this.demoRoot] : roots;
    this.index.setRoots(all);
    const stats = await this.index.rebuild();
    sendJson(res, 200, { ok: true, roots: all, index: stats });
  }
}

export { HttpError, TokenBucket };
