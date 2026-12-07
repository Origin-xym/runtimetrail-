'use strict';

/**
 * 循迹 Node.js 探针。
 *
 * 用法（不改业务代码）：
 *   node -r /path/to/node-probe/register.cjs app.js
 * 或：
 *   NODE_OPTIONS="--require /path/to/node-probe/register.cjs" node app.js
 *
 * 采集方式：包装项目内模块的导出函数与类方法，函数进入/退出各上报一条事件。
 * 只包 XUNJI_NODE_ROOTS 之内的文件，node_modules 默认为外部。
 */

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { AsyncLocalStorage } = require('node:async_hooks');

const env = process.env;

function boolEnv(name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  return !/^(0|false|no|off)$/i.test(raw);
}

const DAEMON = (env.XUNJI_DAEMON || 'http://127.0.0.1:9527').replace(/\/+$/, '');
const ENABLED = boolEnv('XUNJI_NODE_ENABLE', true);
const ENTRY_ONLY = boolEnv('XUNJI_NODE_ENTRY_ONLY', true);
const MAX_EVENTS = Number(env.XUNJI_NODE_MAX_EVENTS || 6000) || 6000;
const PROBE_NAME = env.XUNJI_NODE_NAME || 'node';
const PROBE_ID = env.XUNJI_NODE_PROBE_ID || `node-${process.pid}`;

const ROOTS = (env.XUNJI_NODE_ROOTS || process.cwd())
  .split(path.delimiter)
  .map((r) => r.trim())
  .filter(Boolean)
  .map((r) => path.resolve(r).toLowerCase());

const ENTRIES = new Set(
  (env.XUNJI_NODE_ENTRY || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

const EXCLUDE_SEGMENTS = ['/node_modules/', '/.git/', '/dist/', '/build/', '/out/', '/coverage/', '/.next/'];

if (!ENABLED) {
  return;
}

const als = new AsyncLocalStorage();
const queue = [];
let dropped = 0;
let inFlight = false;
let flushTimer = null;

function newId(prefix) {
  return (prefix || '') + crypto.randomBytes(6).toString('hex');
}

function relSymbol(file) {
  let best = null;
  const lower = file.toLowerCase();
  for (const root of ROOTS) {
    if (lower.startsWith(root) && (!best || root.length > best.length)) best = root;
  }
  const rel = best ? path.relative(best, file) : path.basename(file);
  return rel.split(path.sep).join('/').replace(/\.[^./]+$/, '');
}

function inScope(file) {
  if (!file || file.startsWith('<')) return false;
  const lower = file.toLowerCase().replace(/\\/g, '/');
  for (const seg of EXCLUDE_SEGMENTS) {
    if (lower.includes(seg)) return false;
  }
  return ROOTS.some((root) => lower.startsWith(root.replace(/\\/g, '/')));
}

function formatValue(value, depth) {
  if (value === null) return 'None';
  const t = typeof value;
  if (t === 'string') return value.length > 80 ? JSON.stringify(value.slice(0, 80)) + '…' : JSON.stringify(value);
  if (t === 'number' || t === 'boolean' || t === 'bigint') return String(value);
  if (t === 'undefined') return 'undefined';
  if (t === 'function') return `<fn ${value.name || 'anonymous'}>`;
  if (t === 'symbol') return value.toString();
  if (Array.isArray(value)) {
    if (depth > 1) return `[${value.length}]`;
    return `[${value.slice(0, 5).map((v) => formatValue(v, depth + 1)).join(', ')}${value.length > 5 ? ', …' : ''}]`;
  }
  const name = value.constructor && value.constructor.name ? value.constructor.name : 'Object';
  if (depth > 0) return `<${name}>`;
  const keys = Object.keys(value).slice(0, 6);
  const body = keys
    .map((k) => {
      if (/password|passwd|pwd|secret|token|authorization|cookie|apikey|api_key/i.test(k)) return `${k}=<redacted>`;
      return `${k}=${formatValue(value[k], depth + 1)}`;
    })
    .join(', ');
  return `<${name} ${body}${Object.keys(value).length > keys.length ? ', …' : ''}>`;
}

function formatArgs(args) {
  try {
    const parts = args.slice(0, 8).map((a) => formatValue(a, 0));
    const text = parts.join(', ');
    return text.length > 400 ? text.slice(0, 400) + '…' : text;
  } catch {
    return '<unserializable>';
  }
}

function errorText(err) {
  if (!err) return null;
  try {
    const name = err.name || 'Error';
    const msg = err.message || String(err);
    return `${name}: ${msg}`.slice(0, 300);
  } catch {
    return 'Error';
  }
}

function isEntry(symbol) {
  if (ENTRIES.size === 0) return true;
  if (ENTRIES.has(symbol)) return true;
  for (const entry of ENTRIES) {
    if (symbol === entry || symbol.endsWith('#' + entry) || symbol.includes(entry)) return true;
  }
  return false;
}

function push(event) {
  if (queue.length >= 20000) {
    dropped += 1;
    return;
  }
  queue.push(event);
  schedule();
}

/** 用短定时器合并同一轮调用，30ms 后统一上报；定时器会短暂保住进程，避免退出丢最后一批 */
function schedule() {
  if (flushTimer || inFlight) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush(true);
  }, 30);
}

let seq = 0;

function emit(type, ctx, symbol, extra) {
  seq += 1;
  push({
    v: 1,
    probe: { id: PROBE_ID, lang: 'node', kind: 'agent', name: PROBE_NAME, pid: process.pid },
    traceId: ctx && ctx.traceId ? ctx.traceId : '-',
    spanId: ctx && ctx.spanId ? ctx.spanId : '-',
    parentSpanId: ctx && ctx.parentSpanId ? ctx.parentSpanId : undefined,
    type,
    ts: Date.now(),
    mono: Number(process.hrtime.bigint() / 1000n),
    seq,
    symbol,
    thread: `pid-${process.pid}`,
    ...extra
  });
}

function flush(force) {
  if (queue.length === 0 || inFlight) return;
  if (!force && queue.length < 20) return;
  const batch = queue.splice(0, 50);
  inFlight = true;
  const body = Buffer.from(JSON.stringify(batch), 'utf8');
  let url;
  try {
    url = new URL(DAEMON + '/v1/events');
  } catch {
    inFlight = false;
    return;
  }
  const req = http.request(
    {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length },
      timeout: 800
    },
    (res) => {
      res.resume();
      res.on('end', () => {
        inFlight = false;
        if (queue.length) schedule();
      });
    }
  );
  req.on('error', () => {
    inFlight = false;
    if (queue.length) schedule();
  });
  req.on('timeout', () => {
    req.destroy();
    inFlight = false;
    if (queue.length) schedule();
  });
  req.end(body);
}

function enterSpan(symbol, args) {
  const store = als.getStore();
  if (store) {
    if (ENTRY_ONLY && ENTRIES.size > 0 && isEntry(symbol)) {
      return { traceId: newId('n'), spanId: newId('s'), parentSpanId: undefined, fresh: true };
    }
    return { traceId: store.traceId, spanId: newId('s'), parentSpanId: store.spanId, fresh: false };
  }
  if (ENTRY_ONLY && ENTRIES.size > 0 && !isEntry(symbol)) return null;
  return { traceId: newId('n'), spanId: newId('s'), parentSpanId: undefined, fresh: true };
}

const wrappedMark = Symbol.for('xunji.wrapped');

function wrapFunction(fn, symbol) {
  if (typeof fn !== 'function' || fn[wrappedMark]) return fn;
  const wrapped = function xunjiWrapped(...args) {
    const ctx = enterSpan(symbol, args);
    if (!ctx) return fn.apply(this, args);
    if (ctx.fresh) {
      const trace = { traceId: ctx.traceId, spanId: ctx.spanId, eventCount: 0 };
      _traces.set(ctx.traceId, trace);
    }
    const trace = _traces.get(ctx.traceId);
    if (trace && trace.eventCount > MAX_EVENTS) return fn.apply(this, args);

    const start = process.hrtime.bigint();
    emit('call.enter', ctx, symbol, { callKind: 'function', args: formatArgs(args), argsTruncated: false });
    if (trace) trace.eventCount += 1;

    const finish = (err) => {
      const durUs = Number((process.hrtime.bigint() - start) / 1000n);
      emit('call.exit', ctx, symbol, { durUs, err: errorText(err) });
      if (trace) trace.eventCount += 1;
      flush(false);
    };

    let result;
    try {
      result = als.run(ctx, () => fn.apply(this, args));
    } catch (err) {
      finish(err);
      throw err;
    }

    if (result && typeof result.then === 'function') {
      return result.then(
        (value) => {
          finish(null);
          return value;
        },
        (err) => {
          finish(err);
          throw err;
        }
      );
    }
    finish(null);
    return result;
  };
  Object.defineProperty(wrapped, 'name', { value: fn.name || 'anonymous', configurable: true });
  wrapped[wrappedMark] = true;
  return wrapped;
}

const _traces = new Map();

function isClass(fn) {
  if (typeof fn !== 'function') return false;
  if (fn.prototype && Object.getOwnPropertyNames(fn.prototype).length > 1) return true;
  try {
    return /^class[\s{]/.test(Function.prototype.toString.call(fn));
  } catch {
    return false;
  }
}

function wrapClassMethods(cls, base) {
  const proto = cls.prototype;
  if (!proto) return cls;
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === 'constructor') continue;
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (!desc || typeof desc.value !== 'function') continue;
    try {
      proto[key] = wrapFunction(desc.value, `${base}#${key}`);
    } catch {
      /* 只读属性跳过 */
    }
  }
  return cls;
}

function wrapExports(exported, file, seen) {
  if (!exported || (typeof exported !== 'object' && typeof exported !== 'function')) return exported;
  if (seen.has(exported)) return exported;
  seen.add(exported);

  const base = relSymbol(file);

  if (typeof exported === 'function') {
    // 类：只包原型方法，构造函数保持原样，否则 `new` 会失效
    if (isClass(exported)) return wrapClassMethods(exported, base);
    return wrapFunction(exported, `${base}#${exported.name || 'default'}`);
  }

  for (const key of Object.keys(exported)) {
    const value = exported[key];
    if (typeof value === 'function') {
      if (isClass(value)) {
        wrapClassMethods(value, `${base}.${key}`);
        continue;
      }
      const symbol = `${base}#${key}`;
      try {
        exported[key] = wrapFunction(value, symbol);
      } catch {
        /* getter 或只读属性跳过 */
      }
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      // 一层嵌套对象，够覆盖 export const service = { a, b }
      for (const sub of Object.keys(value)) {
        if (typeof value[sub] !== 'function') continue;
        try {
          value[sub] = wrapFunction(value[sub], `${base}#${key}.${sub}`);
        } catch {
          /* 跳过 */
        }
      }
    }
  }
  return exported;
}

// ---- 模块加载钩子 ----------------------------------------------------------

const originalLoad = Module._load;
const wrappedCache = new WeakSet();

Module._load = function xunjiLoad(request, parent, isMain) {
  const exported = originalLoad.apply(this, arguments);
  try {
    if (!exported || wrappedCache.has(exported)) return exported;
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (!resolved || !inScope(resolved)) return exported;
    wrappedCache.add(exported);
    return wrapExports(exported, resolved, new WeakSet());
  } catch {
    return exported;
  }
};

// ---- HTTP 出站：注入 trace 头 -------------------------------------------------

function applyHeaders(options, ctx) {
  if (!ctx || !options) return;
  options.headers = options.headers || {};
  if (Array.isArray(options.headers)) return;
  options.headers['X-Xunji-Trace-Id'] = ctx.traceId;
  options.headers['X-Xunji-Span-Id'] = ctx.spanId;
}

function normalizeArgs(args) {
  const first = args[0];
  if (typeof first === 'string' || first instanceof URL) {
    const url = typeof first === 'string' ? new URL(first, 'http://localhost') : first;
    const options = {
      hostname: url.hostname,
      port: url.port || undefined,
      path: url.pathname + url.search,
      protocol: url.protocol,
      headers: {}
    };
    if (args[1] && typeof args[1] === 'object') Object.assign(options, args[1]);
    args[0] = options;
    return options;
  }
  return first;
}

for (const [mod, name] of [
  [http, 'http'],
  [https, 'https']
]) {
  const original = mod.request;
  mod.request = function xunjiRequest(...args) {
    try {
      const ctx = als.getStore();
      if (ctx) {
        const options = normalizeArgs(args);
        applyHeaders(options, ctx);
      }
    } catch {
      /* 注入失败不影响请求 */
    }
    return original.apply(this, args);
  };
}

if (typeof globalThis.fetch === 'function') {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = function xunjiFetch(input, init) {
    try {
      const ctx = als.getStore();
      if (ctx) {
        const headers = new Headers((init && init.headers) || (input && input.headers) || {});
        headers.set('X-Xunji-Trace-Id', ctx.traceId);
        headers.set('X-Xunji-Span-Id', ctx.spanId);
        init = { ...(init || {}), headers };
      }
    } catch {
      /* 忽略 */
    }
    return originalFetch.call(this, input, init);
  };
}

// ---- HTTP 入站：接住别的进程传来的 trace -------------------------------------

const originalEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function xunjiServerEmit(type, req, res) {
  if (type === 'request' && req && req.headers) {
    const traceId = req.headers['x-xunji-trace-id'];
    const parentSpanId = req.headers['x-xunji-span-id'];
    if (traceId) {
      const ctx = { traceId: String(traceId), spanId: newId('s'), parentSpanId: parentSpanId ? String(parentSpanId) : undefined };
      _traces.set(ctx.traceId, { traceId: ctx.traceId, spanId: ctx.spanId, eventCount: 0 });
      try {
        emit('entry', ctx, `${req.method} ${req.url}`, {
          method: req.method,
          path: String(req.url || '').split('?')[0],
          query: String(req.url || '').includes('?') ? String(req.url).split('?')[1] : null
        });
      } catch {
        /* 入口事件失败不影响请求 */
      }
      return als.run(ctx, () => originalEmit.apply(this, arguments));
    }
  }
  return originalEmit.apply(this, arguments);
};

// ---- 生命周期与定时 flush -----------------------------------------------------

emit('probe.hello', null, null, {
  langVersion: process.version,
  probeVersion: '0.1.0',
  pid: process.pid,
  scope: ROOTS,
  entry: [...ENTRIES]
});
flush(true);

const timer = null;
void timer;

process.on('exit', () => {
  try {
    emit('probe.bye', null, null, {});
    flush(true);
  } catch {
    /* 进程退出阶段不再抛错 */
  }
});

module.exports = {
  span(name, fn) {
    if (typeof fn !== 'function') return fn;
    return wrapFunction(fn, name);
  }
};
