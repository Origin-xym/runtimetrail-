# xunji-py-probe · 循迹 Python 运行时探针

给循迹补上 Python 运行时轨迹。基于 Python 3.12 的 `sys.monitoring`，在函数进入 / 退出时上报 `call.enter` / `call.exit`，守护进程会把它们和 Java、浏览器事件拼成同一条调用路径。

## 和 Java Agent 的差别

- **不 attach 进程**：通过 `PYTHONPATH` + `sitecustomize.py` 在解释器启动时注入，不动业务代码。
- **不需要重新编译**：探针是纯 Python，改完直接生效。
- **只采项目代码**：`XUNJI_PY_ROOTS` 之外的 `code` 对象在第一次回调时返回 `DISABLE`，标准库、第三方包、`site-packages`、`.venv` 都没有额外开销。
- **async 友好**：`PY_YIELD` 不参与采集，协程 `await` 不会被误判成函数返回。

## 桌面端自动接入（推荐）

装了 0.3.5 及以上的 Windows 客户端后，打开项目根目录即可，不用手动设环境变量：

1. 客户端只读扫描项目，识别 Python 入口（`main.py`、`app.py`、`manage.py`、`__main__.py` 等）；
2. 用 `python -u <入口>` 启动，设置 `PYTHONPATH=<py-probe>` 和 `XUNJI_PY_DAEMON`，探针随解释器启动自动安装；
3. `manage.py` 会自动补 `runserver --noreload`，避免 Django 重载进程重复上报；
4. 接入向导的「语言成分」面板显示 Python 的文件数、角色、入口和运行状态，失败时可单语言重试或停止。

客户端的 Python 运行时需要 3.12+；低于 3.12 时探针会打印一行提示后跳过，面板会标为未运行。下面的手动步骤适合排障、CI 或不用桌面端的场景。

## 快速接入

### 方式一：启动脚本注入（推荐）

```powershell
$env:PYTHONPATH = "D:\开发者工具项目\循迹\xunji\packages\py-probe"
$env:XUNJI_PY_ENABLE = "1"
$env:XUNJI_PY_ROOTS = "D:\your-project"
$env:XUNJI_PY_ENTRY = "CollectorScheduler#run_once"
python your_entry.py
```

`PYTHONPATH` 加进去后，Python 启动时会自动 `import sitecustomize`，`XUNJI_PY_ENABLE=1` 时才真正安装探针。

### 方式二：代码里显式安装

```python
import xunji_py_probe
xunji_py_probe.install()
```

需要先把本目录加进 `sys.path`，并提前设置好环境变量。

### 方式三：只给某一段代码加轨迹

```python
with xunji_py_probe.span("订单同步"):
    sync_orders()
```

（`span` 是可选封装，当前版本主要靠自动插桩，见 `current_context()`。）

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `XUNJI_PY_ENABLE` | `0` | 必须显式设为 `1` 才启用，避免误注入无关进程 |
| `XUNJI_PY_DAEMON` | `http://127.0.0.1:9527` | 守护进程地址 |
| `XUNJI_PY_ROOTS` | 当前工作目录 | 采集范围，多个目录用 `os.pathsep`（Windows 是 `;`）分隔 |
| `XUNJI_PY_ENTRY` | 空 | 轮次入口，逗号分隔；命中时切断旧 trace、开启新轨迹。例如 `CollectorScheduler#run_once,_main`。为空时只有根调用开新轨迹，嵌套调用归并到父轨迹 |
| `XUNJI_PY_NAME` | `python` | 探针显示名，会出现在接入向导里 |
| `XUNJI_PY_MAX_EVENTS` | `6000` | 单条轨迹的事件上限，超出后只维护调用栈、不再上报 |
| `XUNJI_PY_PROBE_ID` | `py-<pid>` | 固定探针 id，一般不用改 |

## 上报的符号格式

和静态索引共用一套规则：

```text
collector-py.core.scheduler.CollectorScheduler#run_once
collector-py.core.watchlist#load
```

也就是「相对项目根目录的模块路径 + `#` + 函数名」。类方法把类名放在 `#` 前，嵌套函数把外层函数名放进 scope。

守护进程的静态索引会同时注册「去掉首段目录」「只留最后一段」等别名，所以 `core.scheduler.CollectorScheduler#run_once` 也能跳到 `collector-py/core/scheduler.py`。

## 跨语言轨迹

探针会包装 `httpx.Client.send` / `httpx.AsyncClient.send`，在当前 trace 里自动加：

```text
X-Xunji-Trace-Id: <traceId>
X-Xunji-Span-Id:  <spanId>
```

Java 侧的 `DispatcherServlet` 会读这两个头，于是 Python 发起的 `/api/v1/orders/import` 会并入同一条轨迹，页面上能看到 `py-*` 和 `jvm-*` 一起出现。

## 限制

- **需要 Python 3.12+**：3.11 及以下没有 `sys.monitoring`，探针会打印一行提示后跳过，不影响业务。
- **不采参数里的复杂对象**：只对 `repr()` 做 200 字符截断；`password` / `token` / `cookie` 等字段直接打 `<redacted>`。
- **跨线程任务不继承 trace**：`asyncio.create_task` 新开的 task 目前只在自己命中 `XUNJI_PY_ENTRY` 时才开新轨迹，不会自动挂到父任务下。
- **Redis 等中间件不传播上下文**：目前只做了 httpx 的 HTTP 头传播；Redis Stream 里的 trace 字段还没有消费端支持。

## 自测

```powershell
python -m unittest discover -s packages/py-probe -p "test_*.py"
```
