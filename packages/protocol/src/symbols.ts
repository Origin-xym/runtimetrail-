/**
 * 符号归一：把探针上报的运行时符号转换成稳定的源码主键。
 *
 * 正式格式：`全限定类名#方法名`
 * 归一目标：
 *   - CGLIB 代理：GameController$$SpringCGLIB$$0#list -> GameController#list
 *   - Spring CGLIB enhancer / fastclass 同理
 *   - JDK 动态代理无法从名字反推接口，由 Java Agent 在运行时解析；
 *     这里只做兜底清理，不改写无法确定的符号。
 */

const CGLIB_SUFFIX = /\$\$(?:SpringCGLIB|EnhancerBySpringCGLIB|FastClassBySpringCGLIB)\$\$[\w$]*/g;

export interface ParsedSymbol {
  className: string;
  methodName: string;
}

/** 去掉 CGLIB 后缀、统一空白；`#` 作为类与方法分隔符 */
export function normalizeSymbol(raw: string): string {
  if (!raw) return '';
  let s = String(raw).trim();
  s = s.replace(CGLIB_SUFFIX, '');
  const hash = s.indexOf('#');
  if (hash < 0) {
    // 兼容验证版的 `.` 分隔格式：Class.method -> Class#method
    s = s.replace(/\s+/g, '');
    const dot = s.lastIndexOf('.');
    if (dot > 0) return `${s.slice(0, dot)}#${s.slice(dot + 1)}`;
    return s;
  }
  const cls = s.slice(0, hash).replace(/\s+/g, '');
  const method = s.slice(hash + 1).trim();
  if (!cls || !method) return s;
  return `${cls}#${method}`;
}

export function parseSymbol(symbol: string): ParsedSymbol {
  const normalized = normalizeSymbol(symbol);
  const hash = normalized.indexOf('#');
  if (hash < 0) return { className: normalized, methodName: '' };
  return {
    className: normalized.slice(0, hash),
    methodName: normalized.slice(hash + 1)
  };
}

/** 界面展示用短符号：Class#method */
export function shortSymbol(symbol: string): string {
  const { className, methodName } = parseSymbol(symbol);
  if (!className) return symbol;
  const simple = className.split('.').pop() || className;
  return methodName ? `${simple}#${methodName}` : simple;
}

/** 只保留类名最后一段（不含方法） */
export function simpleClassName(className: string): string {
  const parts = className.split('.');
  return parts[parts.length - 1] || className;
}

export function isJdkProxySymbol(symbol: string): boolean {
  return /^(?:jdk\.proxy|com\.sun\.proxy)/.test(symbol) || /\$Proxy\d+/.test(symbol);
}

export function isCglibSymbol(symbol: string): boolean {
  return /\$\$(?:SpringCGLIB|EnhancerBySpringCGLIB|FastClassBySpringCGLIB)\$\$/.test(symbol);
}

/**
 * MyBatis statement id -> 符号。
 * `com.foo.GameMapper.selectPage` -> `com.foo.GameMapper#selectPage`
 */
export function mapperStatementToSymbol(statementId: string): string {
  const id = String(statementId || '').trim();
  if (!id) return '';
  if (id.includes('#')) return id;
  const idx = id.lastIndexOf('.');
  if (idx <= 0) return id;
  return `${id.slice(0, idx)}#${id.slice(idx + 1)}`;
}

/** 折叠用的分组键：同一父节点下、同一符号视为重复调用 */
export function foldKeyForSymbol(symbol: string): string {
  return `call:${normalizeSymbol(symbol)}`;
}
