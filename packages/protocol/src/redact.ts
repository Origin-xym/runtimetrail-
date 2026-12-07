/**
 * 参数脱敏。协议要求按参数名匹配，大小写不敏感。
 * Java Agent 里有同样一份实现（com.xunji.agent.Redactor），修改时保持同步。
 */

import { REDACTED, SENSITIVE_KEYS } from './types.js';

const KEY_SET = new Set<string>(SENSITIVE_KEYS.map((k) => k.toLowerCase()));

/** 把 camelCase / snake_case / kebab-case 拆成小写单词，并补上相邻词拼接形式 */
function words(name: string): string[] {
  const parts = String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[_\-\s]+/)
    .map((x) => x.toLowerCase())
    .filter(Boolean);
  const out = [...parts];
  for (let i = 0; i < parts.length - 1; i++) out.push(parts[i] + parts[i + 1]);
  out.push(parts.join(''));
  return out;
}

export function isSensitiveName(name: string | null | undefined): boolean {
  if (!name) return false;
  for (const word of words(name)) {
    if (KEY_SET.has(word)) return true;
  }
  return false;
}

export function redactValue(name: string, value: unknown): unknown {
  return isSensitiveName(name) ? REDACTED : value;
}

/**
 * 按参数名列表脱敏一组值。
 * names 缺失或长度不足时，按位置回退为 `arg0`、`arg1`。
 */
export function redactArgs(
  names: Array<string | null | undefined> | null | undefined,
  values: unknown[]
): unknown[] {
  return values.map((value, index) => {
    const name = names && names[index] ? names[index] : `arg${index}`;
    return redactValue(name, value);
  });
}

/** 截断单个参数，保持类型（字符串直接截断，其他转成描述） */
export function truncateArg(value: unknown, max = 200): { value: unknown; truncated: boolean } {
  if (value == null) return { value, truncated: false };
  if (typeof value === 'string') {
    if (value.length <= max) return { value, truncated: false };
    return { value: value.slice(0, max) + '…', truncated: true };
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { value, truncated: false };
  }
  if (Array.isArray(value)) {
    return { value: `[${value.length}]`, truncated: false };
  }
  if (typeof value === 'object') {
    const ctor = (value as { constructor?: { name?: string } }).constructor?.name;
    return { value: `<${ctor || 'Object'}>`, truncated: false };
  }
  return { value: String(value).slice(0, max), truncated: false };
}
