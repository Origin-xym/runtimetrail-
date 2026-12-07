/**
 * 循迹（Xunji）浏览器探针 v3
 * 协议：xunji-protocol-v1.md
 *
 * 设计要点：
 *   - 只负责「如实记录浏览器侧事实」：用户操作、HTTP 请求、跨进程传播
 *   - traceId 在本地分配：一次操作 = 一个 trace；450ms 关联事件 / 1200ms 连续输入合并
 *   - 元素信息强制嵌套在 target / component，绝不平铺到信封层
 *   - 批量上报：50 条或 200ms；本地最多 5000 条；429 指数退避
 *
 * 注入方式：
 *   <script src="http://127.0.0.1:9527/v1/probe.js"></script>
 * 或 Vite 插件注入（同一份脚本）。
 */
(function () {
  if (window.__xunji) return;
  var VERSION = '0.1.0';

  var cfg = window.__XUNJI_CONFIG__ || {};
  var scriptEl = document.currentScript;
  var daemon = cfg.daemonUrl || cfg.daemon || '';
  if (!daemon && scriptEl && scriptEl.src) {
    try { daemon = new URL(scriptEl.src).origin; } catch (e) { daemon = ''; }
  }
  if (!daemon) daemon = 'http://127.0.0.1:9527';
  daemon = String(daemon).replace(/\/+$/, '');
  var EVENTS = /\/v1\/events$/.test(daemon) ? daemon : daemon + '/v1/events';

  var probeId = 'js-' + rand(8);
  var seq = 0;
  var dropped = 0;
  var sent = 0;

  var MAX_BUFFER = 5000;
  var BATCH_SIZE = 50;
  var BATCH_DELAY = 200;
  var MAX_EVENT_CHARS = 8192;
  var FRESH_MS = 8000;
  var COALESCE_MS = 450;
  var INPUT_COALESCE_MS = 1200;
  var MAX_STACK = 20;

  var queue = [];
  var timer = null;
  var flushing = false;
  var backoffUntil = 0;
  var backoffMs = 0;

  var origFetch = window.fetch ? window.fetch.bind(window) : null;

  var bootTraceId = newId('t');
  var bootSpanId = newId('s');
  var lastPage = page();
  var interacted = false;
  var current = null;      // { traceId, spanId, ts, el }
  var lastOp = null;       // { traceId, rootSpanId, spanId, ts, el, kind }
  var inputState = null;   // { traceId, spanId, ts, el }

  function rand(n) {
    var s = '';
    while (s.length < n) s += Math.random().toString(36).slice(2);
    return s.slice(0, n);
  }

  function newId(prefix) {
    return prefix + Date.now().toString(36) + rand(5);
  }

  function nowMs() {
    return Date.now();
  }

  function mono() {
    try {
      return Math.round(performance.now() * 1e6);
    } catch (e) {
      return Date.now() * 1e6;
    }
  }

  function page() {
    return location.pathname + location.search;
  }

  function envelope(type, traceId, spanId, parentSpanId) {
    var ev = {
      v: 1,
      probe: { id: probeId, lang: 'js', kind: 'browser', name: document.title || 'page' },
      traceId: traceId,
      spanId: spanId,
      type: type,
      ts: nowMs(),
      mono: mono(),
      seq: ++seq
    };
    if (parentSpanId) ev.parentSpanId = parentSpanId;
    return ev;
  }

  // ---------------------------------------------------------------- 上报队列

  function dropOldest(extra) {
    var over = queue.length + extra - MAX_BUFFER;
    if (over > 0) {
      queue.splice(0, over);
      dropped += over;
    }
  }

  function emit(ev) {
    var text;
    try {
      text = JSON.stringify(ev);
    } catch (e) {
      dropped += 1;
      return;
    }
    if (text.length > MAX_EVENT_CHARS) {
      dropped += 1;
      return;
    }
    queue.push(ev);
    dropOldest(0);
    if (queue.length >= BATCH_SIZE) flush(false);
    else schedule(BATCH_DELAY);
  }

  function schedule(ms) {
    if (timer || flushing) return;
    timer = setTimeout(function () {
      timer = null;
      flush(false);
    }, Math.max(0, ms));
  }

  function requeue(batch) {
    if (!batch || batch.length === 0) return;
    queue = batch.concat(queue);
    dropOldest(0);
  }

  async function flush(beaconMode) {
    if (flushing) return;
    if (beaconMode) {
      flushBeacon();
      return;
    }
    if (queue.length === 0) return;
    if (Date.now() < backoffUntil) {
      schedule(backoffUntil - Date.now());
      return;
    }

    flushing = true;
    var batch = queue.splice(0, BATCH_SIZE);
    var body = JSON.stringify(batch);

    try {
      if (!origFetch) throw new Error('fetch unavailable');
      var res = await origFetch(EVENTS, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        keepalive: true
      });
      if (res.status === 204) {
        sent += batch.length;
        backoffMs = 0;
        backoffUntil = 0;
      } else if (res.status === 429) {
        requeue(batch);
        var retryAfter = Number(res.headers.get('retry-after')) || 1;
        backoffMs = Math.min(30000, Math.max(1000, retryAfter * 1000));
        backoffUntil = Date.now() + backoffMs;
      } else {
        requeue(batch);
        backoffMs = Math.min(30000, backoffMs ? backoffMs * 2 : 1000);
        backoffUntil = Date.now() + backoffMs;
      }
    } catch (e) {
      requeue(batch);
      backoffMs = Math.min(30000, backoffMs ? backoffMs * 2 : 1000);
      backoffUntil = Date.now() + backoffMs;
    } finally {
      flushing = false;
    }

    if (queue.length > 0) {
      var wait = backoffUntil > Date.now() ? backoffUntil - Date.now() : BATCH_DELAY;
      schedule(wait);
    }
  }

  function flushBeacon() {
    if (!navigator.sendBeacon || queue.length === 0) return;
    var batch = queue.splice(0, Math.min(200, queue.length));
    var body = JSON.stringify(batch);
    try {
      navigator.sendBeacon(EVENTS, new Blob([body], { type: 'text/plain;charset=UTF-8' }));
    } catch (e) {
      // 页面正在卸载，尽力而为
    }
  }

  // ---------------------------------------------------------------- 元素与组件

  function textOf(el) {
    if (!el) return '';
    var t = '';
    try {
      t = (el.innerText || el.textContent || '').trim();
    } catch (e) {
      t = '';
    }
    return t.replace(/\s+/g, ' ').slice(0, 80);
  }

  function labelOf(el) {
    var label = '';
    try {
      var lbl = el.closest && el.closest('label');
      if (lbl) label = textOf(lbl);
      if (!label && el.labels && el.labels.length) label = textOf(el.labels[0]);
      if (!label && el.getAttribute) {
        label = el.getAttribute('aria-label') || el.getAttribute('title') || '';
      }
      if (!label && el.placeholder) label = el.placeholder;
      if (!label && el.name) label = el.name;
      if (!label && el.id) label = '#' + el.id;
      if (!label) {
        var tag = (el.tagName || '').toLowerCase();
        if (tag === 'button' || tag === 'a' || tag === 'li') label = textOf(el);
      }
    } catch (e) {}
    return String(label || '').replace(/\s+/g, ' ').slice(0, 60);
  }

  function domPath(el) {
    var parts = [];
    var node = el;
    var depth = 0;
    try {
      while (node && node.nodeType === 1 && depth < 4) {
        var tag = node.tagName.toLowerCase();
        var parent = node.parentElement;
        if (!parent) {
          parts.unshift(tag);
          break;
        }
        var index = 1;
        var sib = node;
        while ((sib = sib.previousElementSibling)) {
          if (sib.tagName === node.tagName) index += 1;
        }
        parts.unshift(tag + ':nth-of-type(' + index + ')');
        node = parent;
        depth += 1;
      }
    } catch (e) {}
    return parts.join(' > ').slice(0, 240);
  }

  function describeElement(el) {
    if (!el || !el.tagName) return null;
    var tag = el.tagName.toLowerCase();
    var cls = el.className;
    if (cls && typeof cls !== 'string') cls = '';
    var target = {
      tag: tag,
      elType: el.type || null,
      cls: cls ? String(cls).slice(0, 80) : null,
      id: el.id || null,
      role: el.getAttribute ? el.getAttribute('role') : null,
      label: labelOf(el) || null,
      value: el.value !== undefined && el.value !== null ? String(el.value).slice(0, 120) : null,
      text: textOf(el) || null,
      domPath: domPath(el)
    };
    if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
      target.checked = !!el.checked;
    }
    return target;
  }

  function basename(file) {
    if (!file) return '';
    return String(file).replace(/\\/g, '/').split('/').pop().replace(/\.\w+$/, '');
  }

  function describeVue(el) {
    var chain = [];
    var handler = null;
    var handlerKey = null;
    var handlerInst = null;
    var node = el;

    while (node && node !== document) {
      var inst = node.__vueParentComponent;
      if (inst) {
        var type = inst.type || {};
        var name = type.__name || type.name || basename(type.__file) || 'Anonymous';
        chain.push({ name: name, file: type.__file || null });

        if (!handler) {
          var props = (inst.vnode && inst.vnode.props) || {};
          var keys = Object.keys(props);
          for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            if (/^on[A-Z]/.test(k) && typeof props[k] === 'function') {
              handler = props[k];
              handlerKey = k;
              handlerInst = inst;
              break;
            }
          }
        }
      }
      node = node.parentNode;
    }

    if (chain.length === 0) return null;

    var handlerName = null;
    if (handler) {
      handlerName = handler.name || null;
      if (!handlerName && handlerInst && handlerInst.setupState) {
        var ss = handlerInst.setupState;
        var sk = Object.keys(ss);
        for (var j = 0; j < sk.length; j++) {
          try {
            if (ss[sk[j]] === handler) { handlerName = sk[j]; break; }
          } catch (e) {}
        }
      }
    }

    var pageComp = pickPageComponent(chain);
    return {
      name: pageComp ? pageComp.name : null,
      file: pageComp ? pageComp.file : null,
      chain: chain.map(function (c) { return c.name; }).slice(0, 12),
      handler: handlerName,
      handlerKey: handlerKey
    };
  }

  function describeReact(el) {
    try {
      var keys = Object.keys(el);
      var key = null;
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].indexOf('__reactFiber$') === 0 || keys[i].indexOf('__reactInternalInstance$') === 0) {
          key = keys[i];
          break;
        }
      }
      if (!key) return null;
      var fiber = el[key];
      var chain = [];
      var guard = 0;
      while (fiber && guard++ < 40) {
        var t = fiber.type;
        var name = null;
        if (typeof t === 'function') name = t.displayName || t.name || null;
        else if (t && typeof t === 'object') name = t.displayName || t.name || null;
        if (name && name !== 'Fragment') {
          chain.push({
            name: name,
            file: (fiber._debugSource && fiber._debugSource.fileName) || null
          });
        }
        fiber = fiber.return;
      }
      if (chain.length === 0) return null;
      var pageComp = pickPageComponent(chain);
      return {
        name: pageComp ? pageComp.name : null,
        file: pageComp ? pageComp.file : null,
        chain: chain.map(function (c) { return c.name; }).slice(0, 12),
        handler: null,
        handlerKey: null
      };
    } catch (e) {
      return null;
    }
  }

  function pickPageComponent(chain) {
    for (var i = 0; i < chain.length; i++) {
      if (chain[i].file && /[\\/]src[\\/]/.test(chain[i].file)) return chain[i];
    }
    for (var j = 0; j < chain.length; j++) {
      if (chain[j].file) return chain[j];
    }
    return chain[0] || null;
  }

  function describeComponent(el) {
    return describeVue(el) || describeReact(el);
  }

  // ---------------------------------------------------------------- 操作锚点

  function emitUserOp(traceId, spanId, parentSpanId, kind, el, extra) {
    var ev = envelope('user.op', traceId, spanId, parentSpanId);
    ev.kind = kind;
    ev.page = page();
    if (el) {
      ev.target = describeElement(el);
      var comp = describeComponent(el);
      if (comp) ev.component = comp;
    } else {
      ev.target = null;
      ev.component = null;
    }
    if (extra) {
      if (typeof extra.valueChanged === 'boolean' && ev.target) {
        ev.target.valueChanged = extra.valueChanged;
      }
      for (var k in extra) {
        if (k !== 'valueChanged') ev[k] = extra[k];
      }
    }
    emit(ev);
  }

  function related(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    try {
      return a.contains(b) || b.contains(a);
    } catch (e) {
      return false;
    }
  }

  function startRoot(kind, el, extra) {
    var now = nowMs();
    var traceId = newId('t');
    var spanId = newId('s');
    inputState = null;
    lastOp = { traceId: traceId, rootSpanId: spanId, spanId: spanId, ts: now, el: el, kind: kind };
    current = { traceId: traceId, spanId: spanId, ts: now, el: el };
    interacted = true;
    emitUserOp(traceId, spanId, null, kind, el, extra);
    return { traceId: traceId, spanId: spanId };
  }

  function mergeRelated(kind, el, extra) {
    var now = nowMs();
    if (lastOp && now - lastOp.ts < COALESCE_MS && related(lastOp.el, el)) {
      var spanId = newId('s');
      emitUserOp(lastOp.traceId, spanId, lastOp.spanId, kind, el, extra);
      lastOp.spanId = spanId;
      lastOp.ts = now;
      lastOp.el = el;
      lastOp.kind = kind;
      current = { traceId: lastOp.traceId, spanId: spanId, ts: now, el: el };
      inputState = null;
      return true;
    }
    return false;
  }

  function startOrMerge(kind, el, extra) {
    if (!mergeRelated(kind, el, extra)) startRoot(kind, el, extra);
  }

  function handleInput(el) {
    var now = nowMs();
    if (!el || !isTextInput(el)) return;
    el.__xunjiValue = el.value;

    if (inputState && inputState.el === el && now - inputState.ts < INPUT_COALESCE_MS) {
      inputState.ts = now;
      current = { traceId: inputState.traceId, spanId: inputState.spanId, ts: now, el: el };
      // 同一个 spanId 的更新事件：守护进程按 span 合并，latest target 生效
      emitUserOp(inputState.traceId, inputState.spanId, null, 'input', el, null);
      return;
    }

    var traceId = newId('t');
    var spanId = newId('s');
    inputState = { traceId: traceId, spanId: spanId, ts: now, el: el };
    lastOp = { traceId: traceId, rootSpanId: spanId, spanId: spanId, ts: now, el: el, kind: 'input' };
    current = { traceId: traceId, spanId: spanId, ts: now, el: el };
    interacted = true;
    emitUserOp(traceId, spanId, null, 'input', el, null);
  }

  function handleChange(el) {
    if (!el) return;
    var tag = (el.tagName || '').toLowerCase();
    var valueChanged;
    if (tag === 'select' || el.type === 'checkbox' || el.type === 'radio') {
      valueChanged = true;
    } else {
      var prev = el.__xunjiValue;
      valueChanged = prev !== undefined && prev !== el.value;
      el.__xunjiValue = el.value;
    }

    if (!valueChanged) {
      var ctx = currentContext();
      emitUserOp(ctx.traceId, newId('s'), ctx.spanId || null, 'change', el, { valueChanged: false });
      return;
    }

    startOrMerge('change', el, { valueChanged: true });
  }

  function isTextInput(el) {
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'textarea') return true;
    if (el.isContentEditable) return true;
    if (tag !== 'input') return false;
    var type = String(el.type || 'text').toLowerCase();
    return ['text', 'search', 'number', 'email', 'password', 'tel', 'url', 'date', 'datetime-local', 'time', 'month', 'week'].indexOf(type) >= 0;
  }

  function currentContext() {
    var now = nowMs();
    if (current && now - current.ts < FRESH_MS) return current;
    if (!interacted) return { traceId: bootTraceId, spanId: bootSpanId, ts: now, el: null };
    var traceId = newId('t');
    current = { traceId: traceId, spanId: null, ts: now, el: null };
    return current;
  }

  // 点击输入框 / 复选框 / 下拉框只是「聚焦」或「切换」的前奏，
  // 真正的操作由 input / change 记录，避免一次操作拆成两条轨迹。
  function formControlOf(el) {
    var node = el;
    while (node && node.nodeType === 1) {
      var tag = (node.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return node;
      if (tag === 'label') {
        var control = node.querySelector('input,textarea,select');
        if (control) return control;
      }
      if (node.isContentEditable) return node;
      node = node.parentElement;
    }
    return null;
  }

  // ---------------------------------------------------------------- 事件监听

  document.addEventListener('click', function (e) {
    if (e.button !== undefined && e.button !== 0) return;
    if (!e.target) return;
    if (formControlOf(e.target)) return;
    startOrMerge('click', e.target, null);
  }, true);

  document.addEventListener('input', function (e) {
    if (!e.target) return;
    handleInput(e.target);
  }, true);

  document.addEventListener('change', function (e) {
    if (!e.target) return;
    handleChange(e.target);
  }, true);

  document.addEventListener('submit', function (e) {
    if (!e.target) return;
    startOrMerge('submit', e.target, null);
  }, true);

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.isComposing) return;
    var el = e.target;
    var tag = el && el.tagName ? el.tagName.toLowerCase() : '';
    if (tag !== 'input' && tag !== 'textarea') return;
    startOrMerge('enter', el, null);
  }, true);

  // ---------------------------------------------------------------- 网络

  function shouldTrace(url) {
    if (!url) return false;
    var u = String(url);
    if (u.indexOf('/v1/events') >= 0 || u.indexOf('/v1/probe.js') >= 0) return false;
    if (u.indexOf('/@vite') >= 0 || u.indexOf('.hot-update.') >= 0 || u.indexOf('__vite_ping') >= 0) return false;
    if (u.indexOf('/__xunji') >= 0) return false;
    if (u.charAt(0) === '/') return true;
    try {
      return new URL(u, location.href).origin === location.origin;
    } catch (e) {
      return false;
    }
  }

  function captureStack() {
    try {
      var stack = (new Error()).stack || '';
      return stack.split('\n').slice(1).map(function (line) {
        return line.trim();
      }).filter(function (line) {
        return line && line.indexOf('probe.js') < 0 && line.indexOf('__xunji') < 0;
      }).slice(0, MAX_STACK);
    } catch (e) {
      return [];
    }
  }

  function addTraceHeaders(headers, traceId, spanId) {
    try {
      headers.set('X-Xunji-Trace-Id', traceId);
      headers.set('X-Xunji-Span-Id', spanId);
    } catch (e) {}
  }

  if (origFetch) {
    window.fetch = function (input, init) {
      var url = '';
      if (typeof input === 'string') url = input;
      else if (typeof URL !== 'undefined' && input instanceof URL) url = input.toString();
      else if (input && input.url) url = input.url;
      else if (input && typeof input.toString === 'function') url = String(input);
      if (!shouldTrace(url)) return origFetch.apply(this, arguments);

      var ctx = currentContext();
      var spanId = newId('s');
      var started = nowMs();
      var method = (init && init.method) || (input && input.method) || 'GET';

      init = init || {};
      try {
        var headers = new Headers(init.headers || (input && input.headers) || undefined);
        addTraceHeaders(headers, ctx.traceId, spanId);
        init.headers = headers;
      } catch (e) {}

      emit({
        v: 1,
        probe: { id: probeId, lang: 'js', kind: 'browser', name: document.title || 'page' },
        traceId: ctx.traceId,
        spanId: spanId,
        parentSpanId: ctx.spanId || undefined,
        type: 'http.request',
        ts: nowMs(),
        mono: mono(),
        seq: ++seq,
        method: String(method).toUpperCase(),
        url: String(url).slice(0, 2000),
        stack: captureStack()
      });

      return origFetch.call(this, input, init).then(function (res) {
        emit({
          v: 1,
          probe: { id: probeId, lang: 'js', kind: 'browser', name: document.title || 'page' },
          traceId: ctx.traceId,
          spanId: spanId,
          parentSpanId: ctx.spanId || undefined,
          type: 'http.response',
          ts: nowMs(),
          mono: mono(),
          seq: ++seq,
          status: res.status,
          durMs: nowMs() - started,
          url: String(url).slice(0, 2000)
        });
        return res;
      }).catch(function (err) {
        emit({
          v: 1,
          probe: { id: probeId, lang: 'js', kind: 'browser', name: document.title || 'page' },
          traceId: ctx.traceId,
          spanId: spanId,
          parentSpanId: ctx.spanId || undefined,
          type: 'http.response',
          ts: nowMs(),
          mono: mono(),
          seq: ++seq,
          status: 0,
          durMs: nowMs() - started,
          url: String(url).slice(0, 2000),
          error: String((err && err.message) || err).slice(0, 200)
        });
        throw err;
      });
    };
  }

  if (window.XMLHttpRequest) {
    var xhrOpen = XMLHttpRequest.prototype.open;
    var xhrSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url) {
      this.__xunji = { method: method, url: url };
      return xhrOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function () {
      var meta = this.__xunji;
      if (!meta || !shouldTrace(meta.url)) return xhrSend.apply(this, arguments);

      var xhr = this;
      var ctx = currentContext();
      var spanId = newId('s');
      var started = nowMs();
      var urlText = String(meta.url).slice(0, 2000);
      var method = String(meta.method || 'GET').toUpperCase();

      try {
        this.setRequestHeader('X-Xunji-Trace-Id', ctx.traceId);
        this.setRequestHeader('X-Xunji-Span-Id', spanId);
      } catch (e) {}

      emit({
        v: 1,
        probe: { id: probeId, lang: 'js', kind: 'browser', name: document.title || 'page' },
        traceId: ctx.traceId,
        spanId: spanId,
        parentSpanId: ctx.spanId || undefined,
        type: 'http.request',
        ts: nowMs(),
        mono: mono(),
        seq: ++seq,
        method: method,
        url: urlText,
        stack: captureStack()
      });

      this.addEventListener('loadend', function () {
        emit({
          v: 1,
          probe: { id: probeId, lang: 'js', kind: 'browser', name: document.title || 'page' },
          traceId: ctx.traceId,
          spanId: spanId,
          parentSpanId: ctx.spanId || undefined,
          type: 'http.response',
          ts: nowMs(),
          mono: mono(),
          seq: ++seq,
          status: xhr.status || 0,
          durMs: nowMs() - started,
          url: urlText
        });
      });

      return xhrSend.apply(this, arguments);
    };
  }

  // ---------------------------------------------------------------- 路由与生命周期

  function emitBoot(navigation) {
    var ev = envelope('user.op', bootTraceId, bootSpanId, null);
    ev.kind = 'boot';
    ev.page = page();
    ev.navigation = navigation;
    ev.target = null;
    ev.component = null;
    emit(ev);
  }

  function onRouteChange() {
    var p = page();
    if (p === lastPage) return;
    lastPage = p;

    // 点击路由链接后 1.2s 内的跳转，算同一次操作：
    // 新页面的 onMounted 请求仍归到这次点击的 trace 下。
    if (lastOp && nowMs() - lastOp.ts < 1200) {
      interacted = true;
      return;
    }

    bootTraceId = newId('t');
    bootSpanId = newId('s');
    interacted = false;
    current = null;
    lastOp = null;
    inputState = null;
    emitBoot('spa');
  }

  try {
    var pushState = history.pushState;
    history.pushState = function () {
      var ret = pushState.apply(this, arguments);
      setTimeout(onRouteChange, 0);
      return ret;
    };
    var replaceState = history.replaceState;
    history.replaceState = function () {
      var ret = replaceState.apply(this, arguments);
      setTimeout(onRouteChange, 0);
      return ret;
    };
    window.addEventListener('popstate', function () { setTimeout(onRouteChange, 0); });
    window.addEventListener('hashchange', function () { setTimeout(onRouteChange, 0); });
  } catch (e) {}

  function bye() {
    var ev = envelope('probe.bye', '-', newId('s'), null);
    ev.meta = {
      sent: sent,
      dropped: dropped,
      buffered: queue.length,
      version: VERSION,
      url: location.href
    };
    try {
      var text = JSON.stringify(ev);
      if (text.length <= MAX_EVENT_CHARS) queue.push(ev);
    } catch (e) {}
    flushBeacon();
  }

  window.addEventListener('pagehide', bye);
  window.addEventListener('beforeunload', bye);

  // ---------------------------------------------------------------- 启动

  var hello = envelope('probe.hello', '-', newId('s'), null);
  hello.meta = {
    version: VERSION,
    url: location.href,
    title: document.title,
    ua: navigator.userAgent,
    langVersion: 'js',
    protocol: 1
  };
  emit(hello);
  emitBoot('load');
  flush(false);

  window.__xunji = {
    version: VERSION,
    probeId: probeId,
    flush: function () { return flush(false); },
    state: function () {
      return {
        queue: queue.length,
        sent: sent,
        dropped: dropped,
        backoffMs: backoffMs,
        traceId: current ? current.traceId : bootTraceId
      };
    }
  };
})();
