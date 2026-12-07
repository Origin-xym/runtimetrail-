/**
 * 内存事件仓库。
 *
 * 设计约束（协议 §8.3）：
 *   - 不落盘，进程重启即丢
 *   - 单 trace 上限 20000 事件；超出后只保留 user.op / entry / http.* / depth ≤ 2 的 call.*
 *   - 全局约 200 万事件，超出淘汰最旧的 trace
 */

import type {
  ProbeInfo,
  ProbeStatus,
  TraceDetail,
  TraceSummary,
  UserOpEvent,
  XunjiEvent
} from '@xunji/protocol';
import {
  MAX_EVENTS_GLOBAL,
  MAX_EVENTS_PER_TRACE,
  isLifecycleEvent,
  isUserOp
} from '@xunji/protocol';

const HARD_TRACE_CAP = MAX_EVENTS_PER_TRACE + 5000;

const ALWAYS_KEEP = new Set([
  'user.op',
  'entry',
  'http.request',
  'http.response',
  'db.exec'
]);

export interface SpanInfo {
  spanId: string;
  probeId: string;
  parentSpanId: string | null;
  depth: number;
}

export interface ProbeRecord {
  probe: ProbeInfo;
  firstSeen: number;
  lastSeen: number;
  eventCount: number;
  bye: boolean;
  hello: Record<string, unknown> | null;
}

export interface TraceRecord {
  id: string;
  createdAt: number;
  lastAt: number;
  events: XunjiEvent[];
  probes: Set<string>;
  truncated: boolean;
  dropped: number;
  version: number;
  spanInfo: Map<string, SpanInfo>;
  anchors: UserOpEvent[];
  firstTs: number;
  lastTs: number;
  viewCache?: { version: number; detail: TraceDetail };
  summaryCache?: { version: number; summary: TraceSummary };
}

export interface IngestResult {
  accepted: number;
  invalid: number;
  dropped: number;
}

export interface StoreStats {
  traceCount: number;
  eventCount: number;
  droppedEvents: number;
  truncatedTraces: number;
  invalidEvents: number;
}

function spanKey(probeId: string, spanId: string): string {
  return `${probeId}\u0000${spanId}`;
}

function eventSpanKey(ev: XunjiEvent): string {
  return spanKey(ev.probe?.id || 'unknown', ev.spanId);
}

/** 事件到达守护进程的时间（不写进事件，避免污染协议） */
const recvTsMap = new WeakMap<XunjiEvent, number>();

export function eventRecvTs(ev: XunjiEvent): number {
  return recvTsMap.get(ev) || ev.ts || 0;
}

export class TraceStore {
  readonly traces = new Map<string, TraceRecord>();
  private order: string[] = [];
  private probes = new Map<string, ProbeRecord>();

  maxPerTrace: number;
  maxGlobal: number;

  totalEvents = 0;
  droppedEvents = 0;
  invalidEvents = 0;

  constructor(options: { maxPerTrace?: number; maxGlobal?: number } = {}) {
    this.maxPerTrace = options.maxPerTrace || MAX_EVENTS_PER_TRACE;
    this.maxGlobal = options.maxGlobal || MAX_EVENTS_GLOBAL;
  }

  ingest(events: XunjiEvent[], recvTs = Date.now()): IngestResult {
    let accepted = 0;
    let invalid = 0;
    let dropped = 0;

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') {
        invalid += 1;
        continue;
      }

      this.noteProbeEvent(ev, recvTs);
      recvTsMap.set(ev, recvTs);

      if (isLifecycleEvent(ev)) {
        accepted += 1;
        continue;
      }

      const traceId = String(ev.traceId || '');
      if (!traceId || traceId === '-') {
        invalid += 1;
        continue;
      }

      let record = this.traces.get(traceId);
      if (!record) {
        record = {
          id: traceId,
          createdAt: recvTs,
          lastAt: recvTs,
          events: [],
          probes: new Set(),
          truncated: false,
          dropped: 0,
          version: 0,
          spanInfo: new Map(),
          anchors: [],
          firstTs: ev.ts || recvTs,
          lastTs: ev.ts || recvTs
        };
        this.traces.set(traceId, record);
        this.order.push(traceId);
      }

      record.lastAt = recvTs;
      record.probes.add(ev.probe?.id || 'unknown');
      if (ev.ts && (!record.firstTs || ev.ts < record.firstTs)) record.firstTs = ev.ts;
      if (ev.ts && ev.ts > record.lastTs) record.lastTs = ev.ts;

      const info = this.ensureSpanInfo(record, ev);
      const size = record.events.length;

      if (size >= this.maxPerTrace) {
        record.truncated = true;
        const isCall = ev.type === 'call.enter' || ev.type === 'call.exit';
        if (isCall) {
          if (info.depth > 2 || size >= HARD_TRACE_CAP) {
            record.dropped += 1;
            dropped += 1;
            continue;
          }
        } else if (!ALWAYS_KEEP.has(ev.type) && size >= HARD_TRACE_CAP) {
          record.dropped += 1;
          dropped += 1;
          continue;
        }
      }

      record.events.push(ev);
      record.version += 1;
      record.viewCache = undefined;
      record.summaryCache = undefined;
      if (isUserOp(ev)) record.anchors.push(ev);

      this.totalEvents += 1;
      accepted += 1;
    }

    this.invalidEvents += invalid;
    this.droppedEvents += dropped;

    if (this.totalEvents > this.maxGlobal) {
      this.evictOldest();
    }

    return { accepted, invalid, dropped };
  }

  private noteProbeEvent(ev: XunjiEvent, recvTs: number): void {
    const probe = ev.probe;
    if (!probe || !probe.id) return;
    let rec = this.probes.get(probe.id);
    if (!rec) {
      rec = {
        probe,
        firstSeen: recvTs,
        lastSeen: recvTs,
        eventCount: 0,
        bye: false,
        hello: null
      };
      this.probes.set(probe.id, rec);
    }
    rec.probe = probe;
    rec.lastSeen = recvTs;
    if (isLifecycleEvent(ev)) {
      if (ev.type === 'probe.hello') {
        rec.bye = false;
        rec.hello = (ev.meta as Record<string, unknown>) || null;
      } else {
        rec.bye = true;
      }
    } else {
      rec.eventCount += 1;
    }
  }

  /** 维护 span 深度，用于超限时决定哪些 call.* 还有保留价值 */
  private ensureSpanInfo(record: TraceRecord, ev: XunjiEvent): SpanInfo {
    const key = eventSpanKey(ev);
    const existing = record.spanInfo.get(key);
    if (existing) {
      if (!existing.parentSpanId && ev.parentSpanId) existing.parentSpanId = ev.parentSpanId;
      return existing;
    }

    let depth = 0;
    if (ev.parentSpanId) {
      const parent = this.findSpanInfo(record, ev.parentSpanId);
      depth = parent ? parent.depth + 1 : 1;
    }
    const info: SpanInfo = {
      spanId: ev.spanId,
      probeId: ev.probe?.id || 'unknown',
      parentSpanId: ev.parentSpanId || null,
      depth
    };
    record.spanInfo.set(key, info);
    return info;
  }

  findSpanInfo(record: TraceRecord, spanId: string): SpanInfo | undefined {
    for (const info of record.spanInfo.values()) {
      if (info.spanId === spanId) return info;
    }
    return undefined;
  }

  private evictOldest(): void {
    let guard = 0;
    while (this.totalEvents > this.maxGlobal && this.traces.size > 1 && guard++ < 1000) {
      let oldestId: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [id, rec] of this.traces) {
        if (rec.lastAt < oldestAt) {
          oldestAt = rec.lastAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      this.remove(oldestId);
    }
  }

  remove(traceId: string): boolean {
    const rec = this.traces.get(traceId);
    if (!rec) return false;
    this.totalEvents -= rec.events.length;
    this.traces.delete(traceId);
    this.order = this.order.filter((id) => id !== traceId);
    return true;
  }

  get(traceId: string): TraceRecord | undefined {
    return this.traces.get(traceId);
  }

  /** 插入顺序（旧 -> 新），列表展示时会反转 */
  records(): TraceRecord[] {
    return this.order
      .map((id) => this.traces.get(id))
      .filter((r): r is TraceRecord => !!r);
  }

  clear(): number {
    const count = this.traces.size;
    this.traces.clear();
    this.order = [];
    this.totalEvents = 0;
    for (const rec of this.probes.values()) rec.eventCount = 0;
    return count;
  }

  probeStatuses(): ProbeStatus[] {
    return [...this.probes.values()]
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((rec) => ({
        probe: rec.probe,
        firstSeen: rec.firstSeen,
        lastSeen: rec.lastSeen,
        eventCount: rec.eventCount,
        bye: rec.bye,
        hello: rec.hello
      }));
  }

  stats(): StoreStats {
    let truncated = 0;
    for (const rec of this.traces.values()) if (rec.truncated) truncated += 1;
    return {
      traceCount: this.traces.size,
      eventCount: this.totalEvents,
      droppedEvents: this.droppedEvents,
      truncatedTraces: truncated,
      invalidEvents: this.invalidEvents
    };
  }
}
