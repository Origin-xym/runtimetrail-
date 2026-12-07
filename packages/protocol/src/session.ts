/**
 * 会话锚点规则：从一堆事件里选出代表这次操作的 user.op，并生成人类可读标题。
 *
 * traceId 的分配发生在浏览器探针里（它能看到 DOM，能判断 450ms / 1200ms 合并窗口）；
 * 守护进程负责校验、挑锚点、过滤伪操作（焦点转移引起、值未变化的 change）。
 */

import type { TargetInfo, UserOpEvent, XunjiEvent } from './types.js';

export function isPseudoOp(ev: XunjiEvent): boolean {
  if (ev.type !== 'user.op') return false;
  const target = ev.target as TargetInfo | null | undefined;
  if (ev.kind === 'change' && target && target.valueChanged === false) return true;
  return false;
}

export function isUserOp(ev: XunjiEvent): ev is UserOpEvent {
  return ev.type === 'user.op';
}

/**
 * 挑锚点：
 *   1. 优先没有 parentSpanId 的 user.op（一次操作的根）
 *   2. 其次第一个非伪 user.op
 *   3. 全没有则返回 null（服务端主动请求）
 */
export function pickAnchor(events: XunjiEvent[]): UserOpEvent | null {
  const ops = events.filter((e): e is UserOpEvent => isUserOp(e) && !isPseudoOp(e));
  if (ops.length === 0) return null;
  const root = ops.find((op) => !op.parentSpanId);
  if (root) return root;
  return ops.reduce((best, cur) => {
    const bestSeq = typeof best.seq === 'number' ? best.seq : 0;
    const curSeq = typeof cur.seq === 'number' ? cur.seq : 0;
    return curSeq < bestSeq ? cur : best;
  }, ops[0]);
}

/** 是否只有伪锚点（例如只发生了一次无值变化的 change） */
export function isPseudoOnly(events: XunjiEvent[]): boolean {
  const ops = events.filter(isUserOp);
  if (ops.length === 0) return false;
  return ops.every(isPseudoOp);
}

export function isHiddenTrace(events: XunjiEvent[]): boolean {
  if (events.length === 0) return true;
  if (isPseudoOnly(events)) return true;
  // 只有 boot 锚点、没有任何后续事件，通常是空页面加载，保留但不作为操作展示
  return false;
}

function clip(text: string, max = 24): string {
  const t = String(text || '').trim().replace(/\s+/g, ' ');
  if (!t) return '';
  return t.length > max ? t.slice(0, max) + '…' : t;
}

function targetText(target: TargetInfo | null | undefined): string {
  if (!target) return '';
  const candidates = [target.label, target.text, target.value, target.id, target.cls];
  for (const c of candidates) {
    if (c != null && String(c).trim()) return String(c).trim();
  }
  return target.tag ? `<${target.tag}>` : '';
}

export function describeOperation(anchor: UserOpEvent): string {
  const target = anchor.target || null;
  const label = targetText(target);

  switch (anchor.kind) {
    case 'boot': {
      const nav = anchor.navigation || 'load';
      return nav === 'spa' ? `进入 ${anchor.page || '页面'}` : `加载 ${anchor.page || '页面'}`;
    }
    case 'click':
      return label ? `点击「${clip(label)}」` : '点击页面';
    case 'input': {
      const typed = target?.value != null ? String(target.value).trim() : '';
      return `输入「${clip(typed || label || '内容')}」`;
    }
    case 'change':
      return label ? `切换「${clip(label)}」` : '切换选项';
    case 'submit':
      return label ? `提交「${clip(label)}」` : '提交表单';
    case 'enter':
      return label ? `在「${clip(label)}」回车` : '按下回车';
    default:
      return '页面操作';
  }
}

export function traceTitle(anchor: UserOpEvent | null, fallback?: string): string {
  if (anchor) return describeOperation(anchor);
  return fallback || '服务端请求';
}

/** 一次 trace 里所有 user.op 的简述，用于详情页 */
export function listOperations(events: XunjiEvent[]): Array<{ kind: string; title: string }> {
  return events.filter(isUserOp).map((op) => ({
    kind: op.kind,
    title: describeOperation(op)
  }));
}
