/**
 * 循迹事件协议 v1 —— 类型定义与常量
 *
 * 这份文件是守护进程、浏览器探针、Java Agent、VS Code 插件的共同事实来源。
 * 修改任何字段前先改 xunji-protocol-v1.md，再同步到这里。
 */

export const PROTOCOL_VERSION = 1 as const;
export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_PORT = 9527;
export const EVENTS_PATH = '/v1/events';
export const PROBE_PATH = '/v1/probe.js';

export const MAX_EVENT_BYTES = 8 * 1024;
export const MAX_ARG_CHARS = 200;
export const MAX_STACK_FRAMES = 20;
export const MAX_EVENTS_PER_TRACE = 20_000;
export const MAX_EVENTS_GLOBAL = 2_000_000;
export const MAX_PROBE_BUFFER = 5_000;
export const BATCH_SIZE = 50;
export const BATCH_INTERVAL_MS = 200;

/** 信封保留字段：事件专有字段不得使用这些名字 */
export const RESERVED_ENVELOPE_FIELDS = [
  'v',
  'probe',
  'traceId',
  'spanId',
  'parentSpanId',
  'type',
  'ts',
  'mono',
  'seq'
] as const;

/** 敏感参数名黑名单（大小写不敏感，按参数名匹配） */
export const SENSITIVE_KEYS = [
  'password',
  'pwd',
  'pass',
  'secret',
  'token',
  'authorization',
  'cookie',
  'idcard',
  'id_card',
  'phone',
  'mobile',
  'email',
  'bankcard',
  'cvv'
] as const;

export const REDACTED = '<redacted>';

export type ProbeLang = 'js' | 'java' | 'node' | 'python' | 'go' | 'rust' | 'c' | 'csharp';
export type ProbeKind = 'browser' | 'agent' | 'middleware' | 'cli';

export interface ProbeInfo {
  /** 进程 / 页面实例级唯一 */
  id: string;
  lang: ProbeLang;
  kind: ProbeKind;
  /** 人类可读名称，例如服务名、页面标题 */
  name?: string;
  pid?: number;
}

/** 所有事件的公共信封 */
export interface XunjiEvent {
  v: typeof PROTOCOL_VERSION | number;
  probe: ProbeInfo;
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  type: string;
  ts: number;
  mono: number;
  seq: number;
  [key: string]: unknown;
}

export type UserOpKind = 'click' | 'input' | 'change' | 'submit' | 'enter' | 'boot';

export interface TargetInfo {
  tag?: string;
  /** input 的 type（checkbox / text ...），注意不是事件类型 */
  elType?: string | null;
  cls?: string | null;
  id?: string | null;
  role?: string | null;
  label?: string | null;
  value?: string | null;
  text?: string | null;
  /** change 事件的值是否真的变了；守护进程据此过滤伪操作 */
  valueChanged?: boolean;
  /** 稳定的 DOM 路径，用于判断两次操作是否针对同一区域 */
  domPath?: string | null;
  [key: string]: unknown;
}

export interface ComponentInfo {
  name?: string | null;
  file?: string | null;
  chain?: string[];
  handler?: string | null;
  handlerKey?: string | null;
  [key: string]: unknown;
}

export interface UserOpEvent extends XunjiEvent {
  type: 'user.op';
  kind: UserOpKind;
  target?: TargetInfo | null;
  component?: ComponentInfo | null;
  page?: string | null;
  /** 页面加载 / 路由切换标记，例如 'load' | 'spa' */
  navigation?: string | null;
}

export interface HttpRequestEvent extends XunjiEvent {
  type: 'http.request';
  method: string;
  url: string;
  stack?: string[];
}

export interface HttpResponseEvent extends XunjiEvent {
  type: 'http.response';
  status: number;
  durMs: number;
  url?: string;
  error?: string | null;
}

export interface EntryEvent extends XunjiEvent {
  type: 'entry';
  method: string;
  path: string;
  query?: string | null;
  thread?: string | null;
}

export interface CallEnterEvent extends XunjiEvent {
  type: 'call.enter';
  symbol: string;
  callKind?: 'method' | 'constructor' | 'lambda';
  args?: unknown[];
  argsTruncated?: boolean;
  thread?: string | null;
}

export interface CallExitEvent extends XunjiEvent {
  type: 'call.exit';
  symbol: string;
  durUs?: number;
  err?: string | null;
}

export interface DbExecEvent extends XunjiEvent {
  type: 'db.exec';
  mapperSymbol?: string | null;
  dbKind?: string | null;
  sql: string;
  params?: unknown[];
  rowCount?: number | null;
  durUs?: number | null;
}

export interface ProbeHelloEvent extends XunjiEvent {
  type: 'probe.hello';
  meta?: Record<string, unknown>;
}

export interface ProbeByeEvent extends XunjiEvent {
  type: 'probe.bye';
  meta?: Record<string, unknown>;
}

export type EventType =
  | 'user.op'
  | 'http.request'
  | 'http.response'
  | 'entry'
  | 'call.enter'
  | 'call.exit'
  | 'db.exec'
  | 'probe.hello'
  | 'probe.bye';

/** 生命周期事件不进入 trace */
export function isLifecycleEvent(ev: { type?: string }): boolean {
  return ev.type === 'probe.hello' || ev.type === 'probe.bye';
}

export interface ValidationResult {
  ok: boolean;
  reason?: string;
}

/**
 * 最小信封校验。不校验事件专有字段（由各探针负责），
 * 但必须保证 type / traceId / spanId 不被元素属性覆盖。
 */
export function validateEvent(ev: unknown): ValidationResult {
  if (!ev || typeof ev !== 'object') return { ok: false, reason: 'not_object' };
  const e = ev as Record<string, unknown>;

  if (e.v !== PROTOCOL_VERSION) return { ok: false, reason: 'bad_version' };

  const probe = e.probe as Record<string, unknown> | undefined;
  if (!probe || typeof probe !== 'object') return { ok: false, reason: 'bad_probe' };
  if (typeof probe.id !== 'string' || !probe.id) return { ok: false, reason: 'bad_probe_id' };
  if (typeof probe.lang !== 'string') return { ok: false, reason: 'bad_probe_lang' };
  if (typeof probe.kind !== 'string') return { ok: false, reason: 'bad_probe_kind' };

  if (typeof e.traceId !== 'string' || !e.traceId) return { ok: false, reason: 'bad_trace_id' };
  if (typeof e.spanId !== 'string' || !e.spanId) return { ok: false, reason: 'bad_span_id' };
  if (e.parentSpanId != null && typeof e.parentSpanId !== 'string') {
    return { ok: false, reason: 'bad_parent_span_id' };
  }
  if (typeof e.type !== 'string' || !e.type) return { ok: false, reason: 'bad_type' };
  if (typeof e.ts !== 'number' || !Number.isFinite(e.ts)) return { ok: false, reason: 'bad_ts' };
  if (typeof e.mono !== 'number' || !Number.isFinite(e.mono)) return { ok: false, reason: 'bad_mono' };
  if (typeof e.seq !== 'number' || !Number.isFinite(e.seq)) return { ok: false, reason: 'bad_seq' };

  return { ok: true };
}

/** 事件 JSON 序列化后的字节数（UTF-8） */
export function eventBytes(ev: unknown): number {
  const text = typeof ev === 'string' ? ev : JSON.stringify(ev);
  return Buffer.byteLength(text, 'utf8');
}
