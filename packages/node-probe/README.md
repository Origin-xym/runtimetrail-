# 循迹 Node.js 探针

不改业务代码，用 `--require` 预加载，采集项目内模块的导出函数与类方法。

## 接入

```powershell
$env:NODE_OPTIONS = '--require "D:\path\to\runtimetrail\packages\node-probe\register.cjs"'
$env:XUNJI_NODE_ROOTS = "D:\your-project"
$env:XUNJI_NODE_ENTRY = "main"
node app.js
```

也可以只给单条命令加：`node -r ./register.cjs app.js`。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `XUNJI_NODE_ENABLE` | `1` | 设 `0` 关闭 |
| `XUNJI_DAEMON` | `http://127.0.0.1:9527` | 守护进程地址 |
| `XUNJI_NODE_ROOTS` | 当前工作目录 | 采集范围，多个用 `;` 分隔 |
| `XUNJI_NODE_ENTRY` | 空 | 轮次入口，命中时切断旧 trace、开新轨迹 |
| `XUNJI_NODE_ENTRY_ONLY` | `1` | 只采入口及其下游，启动阶段不进轨迹 |
| `XUNJI_NODE_NAME` | `node` | 接入向导显示的探针名 |
| `XUNJI_NODE_MAX_EVENTS` | `6000` | 单条轨迹事件上限 |

## 做了什么

- 包 `Module._load`：`require` 到 `XUNJI_NODE_ROOTS` 内的模块后，包装其导出函数。
- 类是包装原型方法，不动构造函数，`new` 行为不变。
- 用 `AsyncLocalStorage` 传递 trace/span，`await` 之后仍是同一条调用链。
- 出站请求：包装 `http.request` / `https.request` / `globalThis.fetch`，自动加 `X-Xunji-Trace-Id`、`X-Xunji-Span-Id`。
- 入站请求：包装 `http.Server` 的 `request` 事件，读到头就接入同一条轨迹，并记一条 `entry`（标题会显示 `服务端请求 GET /path`）。

符号格式：`src/service/order#summary`、`src/service/order.OrderService#list`，与静态索引的路径别名对齐。

## 限制

- 只覆盖 CommonJS 的 `require`。ESM 的 `import { foo }` 不会经过 `Module._load`，暂不采集；可以把 ESM 包一层 CJS 再导出，或等后续的 loader hook。
- 只包导出的函数/方法。模块内部互相调用的私有函数不在导出对象上，看不到。
- 异步任务靠 `AsyncLocalStorage` 隔离，`Promise.all`、`setTimeout` 都能继承；跨 `worker_threads` 不继承。

## 自测

```powershell
cd packages/node-probe/examples
$env:XUNJI_NODE_ROOTS=(Get-Location).Path; $env:XUNJI_NODE_ENTRY='main'
node -r ..\register.cjs run.cjs
```

期望在客户端看到 `执行 app#main`，4 步全部命中源码行。
