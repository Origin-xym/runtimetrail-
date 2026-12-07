"""循迹 Python 运行时探针。

只做三件事：

1. 用 ``sys.monitoring``（Python 3.12+）采集业务目录内函数的进入 / 退出；
2. 把当前 trace/span 通过 ``X-Xunji-Trace-Id`` 头传给 Java 后端，实现跨语言轨迹；
3. 按协议 v1 批量上报到守护进程 ``POST /v1/events``。

设计约束与 Java Agent / 浏览器探针保持一致：

* 只采集 ``XUNJI_PY_ROOTS`` 里的文件；标准库和第三方包在第一次回调时
  返回 ``DISABLE``，之后不再产生任何开销。
* 队列 5000 条，满了丢最旧；守护进程不可用时静默丢弃，绝不影响业务。
* ``XUNJI_PY_ENTRY`` 里的符号命中时强制开启新 trace，让常驻进程按业务轮次
  切成一条条轨迹，而不是一整个进程只有一条。

启动方式见同目录 README。
"""

from __future__ import annotations

import atexit
import itertools
import json
import os
import queue
import sys
import threading
import time
import urllib.request
from contextlib import contextmanager

PROTOCOL_VERSION = 1
PROBE_VERSION = "0.1.0"

MAX_ARG_CHARS = 200
MAX_EVENT_BYTES = 8 * 1024
QUEUE_CAPACITY = 5000
BATCH_SIZE = 50

REDACTED = "<redacted>"

SENSITIVE_KEYS = {
    "password",
    "pwd",
    "pass",
    "secret",
    "token",
    "authorization",
    "cookie",
    "idcard",
    "id_card",
    "phone",
    "mobile",
    "email",
    "bankcard",
    "cvv",
}

_env = os.environ

DAEMON = (_env.get("XUNJI_PY_DAEMON") or "http://127.0.0.1:9527").rstrip("/")
MAX_EVENTS = int(_env.get("XUNJI_PY_MAX_EVENTS") or "6000")

_roots: list[str] = [
    os.path.normcase(os.path.abspath(p))
    for p in (_env.get("XUNJI_PY_ROOTS") or os.getcwd()).split(os.pathsep)
    if p.strip()
]

_entry_patterns: list[str] = [
    s.strip() for s in (_env.get("XUNJI_PY_ENTRY") or "").split(",") if s.strip()
]

_probe_id = _env.get("XUNJI_PY_PROBE_ID") or f"py-{os.getpid()}"
_probe = {
    "id": _probe_id,
    "lang": "python",
    "kind": "agent",
    "name": _env.get("XUNJI_PY_NAME") or "python",
    "pid": os.getpid(),
}

# --------------------------------------------------------------------- 基础状态

_local = threading.local()
_seq = itertools.count(1)
_queue: "queue.Queue[dict]" = queue.Queue(maxsize=QUEUE_CAPACITY)
_stop = threading.Event()

_symbol_cache: dict[object, str] = {}
_scope_cache: dict[str, bool] = {}
_module_cache: dict[str, str] = {}

_installed = False
_enabled = False
_running = False
_dropped = 0
_mon = None
_tool_id = 0

_scope_cache_lock = threading.Lock()


class _Frame:
    __slots__ = ("code", "span", "start_ns")

    def __init__(self, code, span: str, start_ns: int) -> None:
        self.code = code
        self.span = span
        self.start_ns = start_ns


class _State:
    __slots__ = ("trace", "stack", "count", "muted")

    def __init__(self, trace: str) -> None:
        self.trace = trace
        self.stack: list[_Frame] = []
        self.count = 0
        self.muted = False


def _log(message: str) -> None:
    try:
        print(f"[xunji-py] {message}", file=sys.stderr)
    except Exception:
        pass


def _next_id(prefix: str) -> str:
    return f"{prefix}{os.urandom(6).hex()}"


def _thread_name() -> str:
    try:
        return threading.current_thread().name
    except Exception:
        return "python"


def _task_key() -> int:
    """同一线程里 asyncio 的多个 task 各自一条调用栈，避免并发串栈。"""
    module = sys.modules.get("asyncio")
    if module is None:
        return 0
    try:
        task = module.current_task()
    except Exception:
        return 0
    return id(task) if task is not None else 0


def _state_table(create: bool) -> dict[int, _State] | None:
    table = getattr(_local, "states", None)
    if table is None and create:
        table = {}
        _local.states = table
    return table


def _peek_state() -> _State | None:
    table = _state_table(False)
    if not table:
        return None
    return table.get(_task_key())


# ------------------------------------------------------------------ 路径与符号


_EXCLUDE_SEGMENTS = (
    os.sep + ".venv" + os.sep,
    os.sep + "venv" + os.sep,
    os.sep + "env" + os.sep,
    os.sep + "site-packages" + os.sep,
    os.sep + "dist-packages" + os.sep,
    os.sep + "__pycache__" + os.sep,
    os.sep + ".tox" + os.sep,
)


def _in_scope(filename: str) -> bool:
    if not filename or filename.startswith("<"):
        # <string> / <frozen ...> 这类虚拟文件没有稳定路径，一律不采
        return False
    key = os.path.normcase(os.path.abspath(filename))
    cached = _scope_cache.get(key)
    if cached is not None:
        return cached
    for marker in _EXCLUDE_SEGMENTS:
        if marker in key:
            _scope_cache[key] = False
            return False
    inside = False
    for root in _roots:
        if key == root or key.startswith(root + os.sep):
            inside = True
            break
    _scope_cache[key] = inside
    return inside


def _module_of(filename: str) -> str:
    """与守护进程静态索引同一套算法：相对 root 的路径去掉 .py 后转成点号。"""
    key = os.path.normcase(os.path.abspath(filename))
    cached = _module_cache.get(key)
    if cached is not None:
        return cached

    module = ""
    for root in _roots:
        try:
            rel = os.path.relpath(key, root)
        except ValueError:
            continue
        if rel.startswith(".."):
            continue
        rel = rel.replace(os.sep, "/")
        if rel.lower().endswith(".py"):
            rel = rel[:-3]
        segs = [s for s in rel.split("/") if s]
        if segs and segs[-1] == "__init__":
            segs.pop()
        module = ".".join(segs)
        break

    _module_cache[key] = module
    return module


def _symbol_of(code) -> str:
    module = _module_of(code.co_filename)
    qual = code.co_qualname
    if ".<locals>." in qual:
        qual = qual.replace(".<locals>.", ".")
    elif qual.startswith("<locals>."):
        qual = qual[len("<locals>."):]

    if "." in qual:
        scope, func = qual.rsplit(".", 1)
        return f"{module}.{scope}#{func}" if module else f"{scope}#{func}"
    return f"{module}#{qual}" if module else qual


def _is_entry(symbol: str) -> bool:
    for pattern in _entry_patterns:
        if symbol.endswith(pattern):
            return True
    return False


# --------------------------------------------------------------------- 事件上报


def _emit(event_type: str, trace_id: str, span_id: str, parent, **fields) -> None:
    if not _enabled:
        return
    body = {
        "v": PROTOCOL_VERSION,
        "probe": _probe,
        "traceId": trace_id,
        "spanId": span_id,
        "type": event_type,
        "ts": int(time.time() * 1000),
        "mono": time.perf_counter_ns(),
        "seq": next(_seq),
    }
    if parent:
        body["parentSpanId"] = parent
    body.update(fields)
    try:
        _queue.put_nowait(body)
    except queue.Full:
        global _dropped
        _dropped += 1
        try:
            _queue.get_nowait()
            _queue.put_nowait(body)
        except Exception:
            pass


def _post(batch: list[dict]) -> None:
    try:
        payload = json.dumps(batch, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except Exception:
        return
    request = urllib.request.Request(
        DAEMON + "/v1/events",
        data=payload,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=3) as response:
            response.read()
    except Exception:
        # 守护进程不在线是常态：静默丢弃，不影响业务
        pass


def _reporter() -> None:
    while not _stop.is_set():
        try:
            first = _queue.get(timeout=0.2)
        except queue.Empty:
            continue

        batch = [first]
        while len(batch) < BATCH_SIZE:
            try:
                batch.append(_queue.get_nowait())
            except queue.Empty:
                break
        _post(batch)


# ------------------------------------------------------------------ 参数格式化


def _short(value) -> str:
    try:
        text = repr(value)
    except Exception:
        text = f"<{type(value).__name__}>"
    if len(text) > MAX_ARG_CHARS:
        return text[: MAX_ARG_CHARS] + "…"
    return text


def _format_args(frame) -> tuple[list[str], bool]:
    if frame is None:
        return [], False
    try:
        code = frame.f_code
        names = list(code.co_varnames[: code.co_argcount + code.co_kwonlyargcount])
        values = frame.f_locals
    except Exception:
        return [], False

    args: list[str] = []
    truncated = False
    for name in names:
        if name in ("self", "cls"):
            continue
        if name.lower() in SENSITIVE_KEYS:
            args.append(f"{name}={REDACTED}")
            continue
        value = values.get(name, "<unset>")
        text = _short(value)
        if len(text) >= MAX_ARG_CHARS:
            truncated = True
        args.append(f"{name}={text}")
    return args, truncated


def _fmt_error(err) -> str | None:
    if err is None:
        return None
    try:
        if isinstance(err, tuple) and len(err) >= 2:
            return f"{err[0].__name__}: {err[1]}"
        if isinstance(err, BaseException):
            return f"{type(err).__name__}: {err}"
        return str(err)
    except Exception:
        return "exception"


# ------------------------------------------------------------------ 采集回调


def _on_start(code, offset):
    try:
        name = code.co_name
        if name == "<module>" or (name.startswith("<") and name.endswith(">")):
            # import 阶段的模块代码、lambda、推导式都不采
            return _mon.DISABLE

        if not _in_scope(code.co_filename):
            return _mon.DISABLE

        symbol = _symbol_cache.get(code)
        if symbol is None:
            symbol = _symbol_of(code)
            _symbol_cache[code] = symbol

        table = _state_table(True)
        key = _task_key()
        state = table.get(key) if table else None
        active = state is not None and bool(state.stack)

        # 配了轮次入口时，entry 之外的调用不采：启动阶段和后台空闲都不进轨迹
        if _entry_patterns and not active and not _is_entry(symbol):
            return None

        if active and _is_entry(symbol):
            # 业务轮次入口：断开上一条 trace，让每轮采集独立成轨迹
            state = _State(_next_id("tp"))
            if table is not None:
                table[key] = state

        if state is None:
            state = _State(_next_id("tp"))
            if table is not None:
                table[key] = state

        if state.count >= MAX_EVENTS:
            state.muted = True

        frame = sys._getframe(1)
        args, args_truncated = _format_args(frame)

        span = _next_id("s")
        parent = state.stack[-1].span if state.stack else None
        state.stack.append(_Frame(code, span, time.perf_counter_ns()))

        if not state.muted:
            state.count += 2
            _emit(
                "call.enter",
                state.trace,
                span,
                parent,
                symbol=symbol,
                callKind="method",
                args=args,
                argsTruncated=args_truncated,
                thread=_thread_name(),
            )
    except Exception:
        pass
    return None


def _leave(code, err) -> None:
    table = _state_table(False)
    if not table:
        return
    key = _task_key()
    state = table.get(key)
    if state is None or not state.stack:
        return

    # 正常情况下栈顶就是当前 code；找不到说明中间有未采集的 frame，容错截断
    index = len(state.stack) - 1
    while index >= 0 and state.stack[index].code is not code:
        index -= 1
    if index < 0:
        return

    removed = state.stack[index:]
    del state.stack[index:]

    if not state.muted:
        for position, frame in enumerate(reversed(removed)):
            error_text = _fmt_error(err) if position == 0 else None
            symbol = _symbol_cache.get(frame.code) or _symbol_of(frame.code)
            duration_us = max(0, (time.perf_counter_ns() - frame.start_ns) // 1000)
            _emit(
                "call.exit",
                state.trace,
                frame.span,
                None,
                symbol=symbol,
                durUs=duration_us,
                err=error_text,
            )

    if not state.stack:
        table.pop(key, None)


def _on_return(code, offset, retval):
    try:
        _leave(code, None)
    except Exception:
        pass


def _on_unwind(code, offset, exception):
    try:
        _leave(code, exception)
    except Exception:
        pass


# --------------------------------------------------------------- HTTP 上下文传播


def _patch_httpx() -> bool:
    if getattr(_patch_httpx, "_done", False):
        return True
    module = sys.modules.get("httpx")
    if module is None:
        return False
    _patch_httpx._done = True

    try:
        original_send = module.Client.send

        def send(self, request, *args, **kwargs):
            _inject(request)
            return original_send(self, request, *args, **kwargs)

        module.Client.send = send

        original_async_send = module.AsyncClient.send

        async def async_send(self, request, *args, **kwargs):
            _inject(request)
            return await original_async_send(self, request, *args, **kwargs)

        module.AsyncClient.send = async_send
    except Exception as exc:
        _log(f"httpx 上下文传播未启用：{exc}")
        return False
    return True


def _inject(request) -> None:
    state = _peek_state()
    if state is None or not state.stack:
        return
    try:
        headers = request.headers
        if "x-xunji-trace-id" not in headers:
            headers["X-Xunji-Trace-Id"] = state.trace
        if "x-xunji-span-id" not in headers:
            headers["X-Xunji-Span-Id"] = state.stack[-1].span
    except Exception:
        pass


def _watch_httpx() -> None:
    while not _stop.is_set():
        if getattr(_patch_httpx, "_done", False):
            return
        if _patch_httpx():
            return
        time.sleep(0.25)


# ------------------------------------------------------------------- 生命周期


def _hello() -> None:
    _emit(
        "probe.hello",
        "-",
        "-",
        None,
        meta={
            "langVersion": sys.version.split()[0],
            "probeVersion": PROBE_VERSION,
            "pid": os.getpid(),
            "scope": _roots,
            "entry": _entry_patterns,
        },
    )


def _shutdown() -> None:
    global _running
    if not _enabled:
        return
    try:
        _emit("probe.bye", "-", "-", None, meta={"reason": "shutdown", "dropped": _dropped})
    except Exception:
        pass

    _stop.set()
    deadline = time.monotonic() + 1.0
    while time.monotonic() < deadline and not _queue.empty():
        batch: list[dict] = []
        while len(batch) < BATCH_SIZE and not _queue.empty():
            try:
                batch.append(_queue.get_nowait())
            except queue.Empty:
                break
        if batch:
            _post(batch)
    _running = False


def install() -> bool:
    """在当前解释器里启用探针。重复调用只生效一次。"""
    global _installed, _enabled, _running, _mon, _tool_id

    if _installed:
        return _enabled
    _installed = True

    if not hasattr(sys, "monitoring"):
        _log("需要 Python 3.12+ 的 sys.monitoring，当前版本跳过")
        return False

    try:
        _mon = sys.monitoring
        events = _mon.events
        tool_id = _mon.PROFILER_ID
        try:
            _mon.use_tool_id(tool_id, "xunji")
        except ValueError:
            tool_id = _mon.COVERAGE_ID
            _mon.use_tool_id(tool_id, "xunji")
        _tool_id = tool_id

        _mon.register_callback(tool_id, events.PY_START, _on_start)
        _mon.register_callback(tool_id, events.PY_RETURN, _on_return)
        _mon.register_callback(tool_id, events.PY_UNWIND, _on_unwind)
        _mon.set_events(tool_id, events.PY_START | events.PY_RETURN | events.PY_UNWIND)
    except Exception as exc:
        _log(f"monitoring 初始化失败：{exc}")
        return False

    _enabled = True
    _running = True

    threading.Thread(target=_reporter, name="xunji-reporter", daemon=True).start()
    threading.Thread(target=_watch_httpx, name="xunji-httpx", daemon=True).start()
    atexit.register(_shutdown)

    _hello()
    _log(
        f"已接入 {DAEMON}，探针 {_probe_id}，范围 {len(_roots)} 个目录"
        + (f"，轮次入口 {_entry_patterns}" if _entry_patterns else "")
    )
    return True


def uninstall() -> None:
    """测试用：停止采集并清空注册。"""
    global _enabled
    if _mon is not None and _tool_id:
        try:
            _mon.set_events(_tool_id, 0)
            _mon.register_callback(_tool_id, _mon.events.PY_START, None)
            _mon.register_callback(_tool_id, _mon.events.PY_RETURN, None)
            _mon.register_callback(_tool_id, _mon.events.PY_UNWIND, None)
            _mon.free_tool_id(_tool_id)
        except Exception:
            pass
    _enabled = False


def current_context() -> dict | None:
    """给业务代码手动取上下文用（可选）。"""
    state = _peek_state()
    if state is None or not state.stack:
        return None
    return {"traceId": state.trace, "spanId": state.stack[-1].span}


@contextmanager
def span(name: str):
    """手动包一段逻辑，适合没有命中 XUNJI_PY_ENTRY 的后台任务。

    用法::

        with xunji_py_probe.span("订单同步"):
            sync_orders()
    """
    state = _peek_state()
    if state is None or not state.stack or not name:
        yield None
        return

    span_id = _next_id("s")
    parent = state.stack[-1].span
    start_ns = time.perf_counter_ns()
    _emit(
        "call.enter",
        state.trace,
        span_id,
        parent,
        symbol=name,
        callKind="method",
        args=[],
        argsTruncated=False,
        thread=_thread_name(),
    )
    try:
        yield {"traceId": state.trace, "spanId": span_id}
    except BaseException as exc:
        _emit(
            "call.exit",
            state.trace,
            span_id,
            None,
            symbol=name,
            durUs=max(0, (time.perf_counter_ns() - start_ns) // 1000),
            err=_fmt_error(exc),
        )
        raise
    _emit(
        "call.exit",
        state.trace,
        span_id,
        None,
        symbol=name,
        durUs=max(0, (time.perf_counter_ns() - start_ns) // 1000),
        err=None,
    )
