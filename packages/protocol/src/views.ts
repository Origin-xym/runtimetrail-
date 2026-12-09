/**
 * 守护进程对外返回的视图模型（也是 VS Code 插件消费的结构）。
 * 事件本身是事实；这里的结构是「重建后的路径」，允许丢失部分执行细节。
 */

import type { ComponentInfo, ProbeInfo, TargetInfo, UserOpKind } from './types.js';

export interface SourceLocation {
  file: string;
  line: number;
  /** 声明/方法体的结束行；只有单行声明时等于 line */
  endLine?: number;
  /** method=方法声明；class=只找到类型声明（如 MyBatis-Plus 继承方法） */
  kind?: 'method' | 'class';
}

export type TraceNodeType = 'op' | 'http' | 'entry' | 'call' | 'db';

export interface TraceNodeView {
  id: string;
  type: TraceNodeType;
  title: string;
  subtitle?: string | null;
  /** 规范化符号，仅 call / db 有 */
  symbol?: string | null;
  count: number;
  /** 代表节点单次耗时（微秒） */
  durUs?: number;
  durUsTotal?: number;
  durUsMax?: number;
  errorCount: number;
  file?: string | null;
  line?: number | null;
  /** 方法体结束行，用于在源码里高亮完整范围 */
  endLine?: number | null;
  statusCode?: number | null;
  sql?: string | null;
  params?: unknown[] | null;
  meta: Record<string, unknown>;
  children: TraceNodeView[];
}

export interface StepView {
  index: number;
  depth: number;
  nodeType: TraceNodeType;
  spanId: string;
  title: string;
  subtitle?: string | null;
  symbol?: string | null;
  count: number;
  durUs?: number;
  durUsMax?: number;
  errorCount: number;
  file?: string | null;
  line?: number | null;
  /** 方法体结束行，用于在源码里高亮完整范围 */
  endLine?: number | null;
  statusCode?: number | null;
  sql?: string | null;
  params?: unknown[] | null;
  /** 该步骤的原始上下文（args / thread / url 等） */
  meta?: Record<string, unknown>;
  hasChildren: boolean;
}

export interface TargetSummary {
  tag?: string;
  label?: string | null;
  value?: string | null;
  text?: string | null;
  domPath?: string | null;
  elType?: string | null;
}

export interface ComponentSummary {
  name?: string | null;
  file?: string | null;
  handler?: string | null;
  handlerKey?: string | null;
  chain?: string[];
}

export interface TraceAnchorView {
  kind: UserOpKind | string;
  title: string;
  page: string | null;
  navigation?: string | null;
  target?: TargetSummary | null;
  component?: ComponentSummary | null;
}

export interface TraceStats {
  eventCount: number;
  spanCount: number;
  stepCount: number;
  rawCallCount: number;
  uniqueSymbolCount: number;
  errorCount: number;
  /** 1 - folded/raw，0..1 */
  reduction: number;
}

export interface TraceWarning {
  code: string;
  message: string;
}

export type TraceStatus = 'ok' | 'warn' | 'error';

export interface TraceSummary {
  id: string;
  title: string;
  kind: string;
  page: string | null;
  startedAt: number;
  durationMs: number;
  eventCount: number;
  stepCount: number;
  rawCallCount: number;
  errorCount: number;
  probes: string[];
  hasAnchor: boolean;
  truncated: boolean;
  status: TraceStatus;
  /** 浏览器探针记录的路由 */
  url?: string | null;
}

export interface TraceDetail {
  summary: TraceSummary;
  anchor: TraceAnchorView | null;
  roots: TraceNodeView[];
  steps: StepView[];
  warnings: TraceWarning[];
  stats: TraceStats;
  probes: ProbeInfo[];
  /** 静态索引是否命中了调用路径 */
  indexHit?: number;
  indexMiss?: number;
}

export interface TraceListResponse {
  traces: TraceSummary[];
  total: number;
  hiddenPseudo: number;
  generatedAt: number;
  stats: {
    eventCount: number;
    traceCount: number;
    droppedEvents: number;
  };
}

export interface ProbeStatus {
  probe: ProbeInfo;
  firstSeen: number;
  lastSeen: number;
  eventCount: number;
  bye: boolean;
  hello?: Record<string, unknown> | null;
}

export interface IndexStatus {
  roots: string[];
  builtAt: number;
  files: number;
  javaSymbols: number;
  javaClasses: number;
  /** Python def / 方法声明的索引条数（含模块名后缀别名） */
  pythonSymbols?: number;
  /** Node / Go / Rust / C·C++ 函数声明的索引条数 */
  codeSymbols?: number;
  components: number;
  error?: string | null;
}

export interface DaemonStatus {
  ok: boolean;
  product: 'xunji';
  version: string;
  pid: number;
  port: number;
  startedAt: number;
  uptimeSec: number;
  traceCount: number;
  eventCount: number;
  droppedEvents: number;
  truncatedTraces: number;
  probes: ProbeStatus[];
  index: IndexStatus;
  limits: {
    maxEventsPerTrace: number;
    maxEventsGlobal: number;
    maxEventBytes: number;
  };
}

export interface TraceEventsResponse {
  traceId: string;
  total: number;
  offset: number;
  limit: number;
  events: unknown[];
}

/** 前端组件信息在锚点上的投影 */
export function summarizeComponent(component: ComponentInfo | null | undefined): ComponentSummary | null {
  if (!component) return null;
  return {
    name: component.name ?? null,
    file: component.file ?? null,
    handler: component.handler ?? null,
    handlerKey: component.handlerKey ?? null,
    chain: component.chain || []
  };
}

export function summarizeTarget(target: TargetInfo | null | undefined): TargetSummary | null {
  if (!target) return null;
  return {
    tag: target.tag,
    label: target.label ?? null,
    value: target.value ?? null,
    text: target.text ?? null,
    domPath: target.domPath ?? null,
    elType: target.elType ?? null
  };
}
