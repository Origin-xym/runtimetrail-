import crypto from 'node:crypto';
import path from 'node:path';

export function nowMs(): number {
  return Date.now();
}

export function newId(prefix = 't'): string {
  return `${prefix}${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
}

export function newSpanId(): string {
  return `s-${crypto.randomBytes(5).toString('hex')}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export function truncate(text: string, max = 120): string {
  const t = String(text ?? '');
  return t.length > max ? t.slice(0, max) + '…' : t;
}

export function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatDuration(us: number | null | undefined): string {
  if (us == null || !Number.isFinite(us)) return '';
  if (us < 1000) return `${Math.round(us)}µs`;
  if (us < 1_000_000) return `${(us / 1000).toFixed(us < 10_000 ? 1 : 0)}ms`;
  return `${(us / 1_000_000).toFixed(2)}s`;
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function normalizePathForDisplay(p: string): string {
  return p.split(path.sep).join('/');
}

/** 判断 child 是否在 parent 目录内（Windows 大小写不敏感） */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function unique<T>(list: T[]): T[] {
  return [...new Set(list)];
}
