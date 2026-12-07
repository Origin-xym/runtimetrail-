# 循迹（Xunji）事件协议 v1

> 状态：v1 定稿
> 依据：两轮技术验证（登录链路 / 多条件搜索链路）的实测结果

## 0. 命名

| 项 | 取值 |
|---|---|
| 中文名 | **循迹** |
| 英文名 | RuntimeTrail（对外仓库名）；Xunji 保留为代码/协议前缀 |
| Java 包名 | `com.xunji.*` |
| HTTP 头 | `X-Xunji-Trace-Id`、`X-Xunji-Span-Id` |
| 守护进程 | `127.0.0.1:9527` |
| 探针下发 | `GET /v1/probe.js` |
| 事件上报 | `POST /v1/events` |

「循迹」= 循着执行轨迹读代码。
HTTP 头带产品前缀，是为了不和 OpenTelemetry 的 `traceparent` 等既有方案冲突。

---

## 1. 设计前提（来自验证结论）

| 验证发现 | 对协议的要求 |
|---|---|
| 元素属性 `type` 覆盖了事件类型 `ui.click` | 顶层字段必须保留名清单，元素信息强制嵌套 |
| 浏览器与 JVM 时钟不同源 | 跨进程顺序靠因果（span 父子），不靠时间戳 |
| 跨 ClassLoader / 跨线程归因 | 用 `spanId` / `parentSpanId` 构成调用树，不能用 depth 计数器 |
| 全量采集产生 218 万事件 | 探针必须批量上报，守护进程必须限流 |
| 参数可能含明文密码 | 内置敏感字段脱敏规则 |
| Java 拿不到行号、JS 栈在 Promise 边界断裂 | 协议只带 `symbol`，文件行号由守护进程静态解析 |

---

## 2. 传输层

```
探针 ──HTTP POST──▶ 守护进程 (127.0.0.1:9527)
```

| 项 | 约定 |
|---|---|
| 端点 | `POST /v1/events`，body 为 JSON 数组（批量） |
| 响应 | `204 No Content`；`429` 表示探针应退避 |
| 批量 | 攒满 50 条或 200ms 上报一次，避免逐条刷盘 |
| 绑定 | 守护进程只监听 `127.0.0.1`，不暴露到网络 |
| 探针下发 | `GET /v1/probe.js`（前端探针由守护进程提供，便于独立升级） |
| 跨域 | 前端探针若直连守护进程，守护进程需返回 `Access-Control-Allow-Origin: *`（仅限本地） |

> 验证版用的是「追加写 JSONL 文件」，正式版改为 HTTP。理由：前端探针无法写文件，且文件方式在高频场景下不可控。

---

## 3. 事件信封（所有事件共有）

```json
{
  "v": 1,
  "probe": { "id": "jvm-28872", "lang": "java", "kind": "agent" },
  "traceId": "t1a2b3c4d5",
  "spanId": "s-9f2e1a",
  "parentSpanId": "s-3d1a7c",
  "type": "call.enter",
  "ts": 1733364000123,
  "mono": 918273645123,
  "seq": 42
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `v` | 是 | 协议版本，当前 `1` |
| `probe.id` | 是 | 探针实例标识，进程级唯一 |
| `probe.lang` | 是 | `js` / `java` / `node` / `python` / `go` / `rust` / `c` / `csharp`；C++ 复用 `c`（同一套原生探针） |
| `probe.kind` | 是 | `browser` / `agent` / `middleware` / `cli` |
| `traceId` | 是 | 一次用户操作的标识 |
| `spanId` | 是 | 一个工作单元的标识 |
| `parentSpanId` | 否 | 父工作单元；顶层事件省略 |
| `type` | 是 | 事件类型，见第 4 节 |
| `ts` | 是 | 墙上时钟，Unix 毫秒 |
| `mono` | 是 | 进程内单调时钟，纳秒。**仅用于同进程内排序** |
| `seq` | 是 | 探针内单调递增序号 |

### 3.1 保留字段名（重要）

以下名称**只允许**出现在信封层，任何事件类型的专有字段不得使用：

```
v  probe  traceId  spanId  parentSpanId  type  ts  mono  seq
```

**元素 / 目标对象的信息一律嵌套在 `target` 或 `component` 下**，不得平铺到顶层。
这条规则是为了杜绝验证中出现的 bug：元素属性 `type`（如 `checkbox`）覆盖了事件类型 `ui.click`。

---

## 4. 事件类型

### 4.1 `user.op` —— 用户操作锚点

一次用户操作（或一次页面加载）。**每个 trace 有且仅有一个 `user.op` 作为起点。**

```json
{
  "type": "user.op",
  "kind": "click",
  "target": {
    "tag": "li",
    "elType": null,
    "cls": "number",
    "label": "第 2 页",
    "value": null,
    "text": "2"
  },
  "component": {
    "name": "GameList",
    "file": "D:/path/to/your-project/frontend/src/views/list/GameList.vue",
    "chain": ["GameList", "App"],
    "handler": "handleCurrentChange2",
    "handlerKey": "onClick"
  },
  "page": "/games"
}
```

| 字段 | 说明 |
|---|---|
| `kind` | `click` / `input` / `change` / `submit` / `enter` / `boot` |
| `target` | 元素语义信息。`elType` 是 input 的 type（**不是**事件类型） |
| `component` | Vue 组件信息。`handler` 拿不到时为 `null`（`watch`/`emit` 模式） |
| `page` | 当前路由 |

**`kind: "boot"`** 表示页面加载，用于归集 onMounted 期间的并发请求。

### 4.2 `http.request` / `http.response` —— 浏览器侧 HTTP

```json
{
  "type": "http.request",
  "method": "GET",
  "url": "/api/games?page=1&size=20&keyword=%E8%B5%9B%E5%8D%9A",
  "stack": ["at submit (LoginView.vue:49:26)", "..."]
}
```

```json
{
  "type": "http.response",
  "status": 200,
  "durMs": 412
}
```

`stack` 上限 20 帧。**已知局限**：axios 的 Promise 边界会导致栈只剩 3 帧，
前端 handler 到发请求之间的链路需要守护进程用静态分析补全。

### 4.3 `entry` —— 服务端请求入口

```json
{
  "type": "entry",
  "method": "GET",
  "path": "/api/games",
  "query": "page=1&size=20",
  "thread": "http-nio-8081-exec-2"
}
```

### 4.4 `call.enter` / `call.exit` —— 方法调用

```json
{
  "type": "call.enter",
  "symbol": "com.gameprice.game.service.impl.GameServiceImpl#toItem",
  "callKind": "method",
  "args": ["<Game>", "<Map>", "<List>", "<LocalDateTime>"],
  "argsTruncated": false,
  "thread": "http-nio-8081-exec-2"
}
```

```json
{
  "type": "call.exit",
  "symbol": "com.gameprice.game.service.impl.GameServiceImpl#toItem",
  "durUs": 412,
  "err": null
}
```

| 字段 | 说明 |
|---|---|
| `symbol` | 规范化符号：`全限定类名#方法名`。**这是定位源码的主键** |
| `callKind` | `method` / `constructor` / `lambda` |
| `args` | 参数描述。复杂对象只记 `<类名>`，不调 `toString()` |
| `argsTruncated` | 参数被截断时为 `true` |
| `err` | 异常时为 `类名: message` |

### 4.5 `db.exec` —— 数据库语句执行

由数据访问层探针（MyBatis 拦截器 / JDBC 代理）上报。

```json
{
  "type": "db.exec",
  "mapperSymbol": "com.gameprice.game.mapper.GameMapper#selectAppPage",
  "dbKind": "mysql",
  "sql": "SELECT id, name, name_en, cover_url, game_type_id, status FROM game WHERE status = ? AND (name LIKE ? OR name_en LIKE ?) ORDER BY id DESC LIMIT ?, ?",
  "params": [1, "%赛博%", "%赛博%", 0, 20],
  "rowCount": 1,
  "durUs": 590694
}
```

| 字段 | 说明 |
|---|---|
| `mapperSymbol` | 发起语句的 Mapper 方法，用于挂到调用树对应节点下。拿不到时为 `null` |
| `dbKind` | `mysql` / `postgres` / `redis` / ... |
| `sql` | **骨架化 SQL**：所有字面量替换为 `?`，保留表名、列名、JOIN、WHERE、ORDER BY 结构 |
| `params` | 实际参数值。字符串截断 200 字符；命中脱敏黑名单则 `<redacted>` |
| `rowCount` | 影响行数或返回行数 |
| `durUs` | 执行耗时 |

**为什么骨架化**：`WHERE name LIKE '%赛博%'` 里的字面量可能含用户输入。
骨架化后既保留可读结构（讲解时能说清「按名称模糊匹配」），又避免把原始输入拼进 SQL 文本。
参数值单独放 `params`，守护进程可按需二次脱敏或整体丢弃。

**探针配置**：`sqlParams: "on" | "off"`，默认 `on`。
设为 `off` 时只报 `sql` 骨架，不报 `params`。

### 4.6 `probe.hello` / `probe.bye` —— 探针生命周期

```json
{
  "type": "probe.hello",
  "meta": { "langVersion": "17.0.12", "scope": "com.gameprice", "agentVersion": "0.1.0" }
}
```

---

## 5. traceId / spanId 语义

### 5.1 定义

- **`traceId`** = 一次用户操作。从点击到界面稳定，算一个 trace。
- **`spanId`** = 一个工作单元。`user.op`、`http.request`、`entry`、每次 `call.enter` 各占一个 span。
- **`parentSpanId`** = 构成调用树。守护进程靠它重建路径，**不依赖 depth 计数**。

### 5.2 跨进程传播

```
浏览器                              JVM
user.op  (spanId=A)
  └ http.request (spanId=B, parent=A)
      │  请求头:
      │    X-Xunji-Trace-Id:  <traceId>
      │    X-Xunji-Span-Id:   B
      ▼
                        entry (spanId=C, parent=B)
                          └ call.enter (spanId=D, parent=C)
                              └ call.enter (spanId=E, parent=D)
```

服务端探针从请求头读出 `traceId` 和父 span，写入当前线程上下文。
后续 `call.enter` 的 `parentSpanId` 指向当前 span。

### 5.3 线程与异步（重要改动项）

验证版的 Java Agent 用 **depth 计数器**做嵌套，这是错的：
- 线程池 / 异步任务里 depth 会错乱
- 定时任务与请求共用线程时无法归因

**正式版必须改成 spanId 栈**：
- 每线程维护 `Deque<spanId>`，进入 push、退出 pop
- 跨线程传递时显式携带 `(traceId, parentSpanId)`（`Runnable` / `Callable` 包装）
- 定时任务、后台线程没有 traceId 时**不采集**（避免噪音）

---

## 6. 顺序与时钟

| 场景 | 依据 |
|---|---|
| 同进程内事件顺序 | `seq`（探针内单调），`mono` 辅助 |
| 跨进程事件顺序 | **因果关系**（span 父子链），不看时间戳 |
| 丢弃判定、超时 | 守护进程的接收时间 `recvTs` |

浏览器与 JVM 的 `ts` 可能相差数百毫秒甚至更多，**不能用它排跨进程顺序**。
守护进程重建路径时，一律按 span 树深度优先 + 同层 `seq` 排序。

---

## 7. 约束与限流

| 项 | 上限 |
|---|---|
| 单事件大小 | 8 KB，超出则探针本地丢弃并计数 |
| 单个 arg | 200 字符，超出截断 + `argsTruncated: true` |
| `stack` | 20 帧 |
| 单 trace 事件数 | 20000，超出后只保留 `user.op` / `entry` / `http.*` / depth ≤ 2 的 `call.*` |
| 探针本地缓冲 | 5000 条，守护进程不可用时丢弃最旧的 |

### 7.1 敏感字段脱敏（必须实现）

探针内置黑名单，命中则替换为 `<redacted>`：

```
password  pwd  pass  secret  token  authorization  cookie
idcard  id_card  phone  mobile  email  bankcard  cvv
```

黑名单按**参数名**匹配（大小写不敏感）。这条不是可选项——
验证版如果遇到直接传 String 密码的方法，会把明文写进 trace。

---

## 8. 守护进程侧处理（协议的下游）

协议只负责「把事实如实送到」，以下由守护进程完成。

### 8.1 路径重建

1. **会话切分**：按 `traceId` 聚合；`kind: "boot"` 作为页面加载会话
2. **事件合并**：`user.op` 在 450ms 内的关联事件（click→change）合并为一次操作；
   1200ms 内的连续 `input` 合并为一次操作
3. **折叠降噪**：按 `(symbol, parentSymbol)` 分组，重复调用折叠为 `×N`
   （实测：124 次调用 → 30 个节点，减少 76%）
4. **代理去重**：`Xxx$$SpringCGLIB$$0#m` 与 `Xxx#m` 视为同一节点
5. **符号归一**：`jdk.proxy3.$Proxy130#selectList` → 通过接口反查映射回 `GameTypeMapper#selectList`
6. **过滤伪操作**：值未变化的 `change`（焦点转移引起）不作为操作锚点
7. **挂载 SQL**：`db.exec` 按 `mapperSymbol` 挂到对应 Mapper 调用节点下

### 8.2 静态分析补全（已定）

探针拿不到的信息，由守护进程用静态索引（LSP / tree-sitter）补：

| 缺口 | 补全方式 |
|---|---|
| **源码行号** | `symbol` → 文件 + 声明行号。这是跳转到源码的基础 |
| **前端 handler 缺失** | `component.file` + `target` 语义 → 在该 SFC 内定位 `emit(...)` / `watch(...)` 触发点 |
| **前端 handler → HTTP 链路** | 运行时栈在 axios 的 Promise 边界断裂，需沿导入图 + 调用图静态推导 |
| **Mapper 实现语义** | `$ProxyNN#selectList` → 接口方法 → 关联的 XML / 注解 SQL |

> 静态索引在守护进程启动时建立，文件变更时增量更新。

### 8.3 存储（已定）

**不落盘**。采用内存环形缓冲：

| 项 | 约定 |
|---|---|
| 单 trace 上限 | 20000 事件 |
| 全局上限 | 约 200 万事件（数百 MB），超出淘汰最旧的 trace |
| 持久化 | 无。进程重启即丢失 |
| 导出 | `POST /v1/traces/{id}/export` 按需导出为 JSONL |
| 查询 | `GET /v1/traces` 列表、`GET /v1/traces/{id}` 详情 |

理由：这是实时伴随工具，价值在「当下理解」，长期留存会引入隐私与磁盘问题。

### 8.4 前端探针注入（已定）

**协议不规定注入方式**，只规定上报端点 `POST /v1/events`。
探针脚本统一由守护进程提供（`GET /v1/probe.js`），注入方式可替换：

| 阶段 | 方式 | 覆盖范围 |
|---|---|---|
| 现在 | Vite 插件注入 `<script src>`（已验证，零侵入） | 仅 Vite 项目 |
| 以后 | 浏览器扩展 content script | 任意前端项目，不改任何配置 |

两种方式用同一份探针脚本、同一套上报协议，守护进程和插件层完全无感知。

---

## 9. 决策记录

### 9.1 已定（原待确认项）

| # | 议题 | 决定 | 落在哪一节 |
|---|---|---|---|
| 1 | 是否记录 SQL 语句文本 | **记录**，但骨架化：字面量替换为 `?`，参数值单独放 `params` 并脱敏；可用 `sqlParams: off` 关闭参数 | §4.5、§7.1 |
| 2 | 前端探针注入方式 | **协议与注入方式解耦**。现在用 Vite 插件，以后换浏览器扩展，探针脚本与上报协议不变 | §8.4 |
| 3 | `component.handler` 拿不到时的兜底 | **守护进程静态分析补**：从 `component.file` + `target` 语义定位触发点 | §8.2 |
| 4 | 事件是否落盘留存 | **不落盘**。内存环形缓冲 + 按需导出 | §8.3 |

### 9.2 后续待定

**桌面 / 命令行探针的事件类型。** 现有事件类型假定「浏览器 UI → HTTP → 服务端」这条链路，
桌面与命令行场景需要另行定义：

| 场景 | `entry` 的语义 | `user.op` 的语义 | 需要新增的字段 |
|---|---|---|---|
| 命令行 | 进程启动 + 命令行参数 | 无（用 `kind: "boot"` 代替） | `argv`、`cwd` |
| 桌面 GUI | 窗口 / 进程启动 | UI Automation 捕获的控件操作 | `target.automationId`、`target.controlType`、`target.name` |

`component` 概念不适用于非 Web 前端，桌面探针的 `user.op` 省略该字段。

这块等实际要做桌面 / 命令行探针时再细化，**不影响当前前端 + Java 的实现**。

---

## 附：与验证版的差异

| 项 | 验证版 | 正式版 |
|---|---|---|
| 传输 | 追加写 JSONL 文件 | HTTP POST 批量 |
| 事件类型 | `ui.click` / `net.request` / `enter` / `exit` / `request` | `user.op` / `http.*` / `call.*` / `entry` / `db.exec` |
| 嵌套 | depth 计数器 | `spanId` / `parentSpanId` |
| 元素信息 | 平铺（导致过字段冲突 bug） | 嵌套在 `target` / `component` |
| 脱敏 | 无 | 参数名黑名单 |
| SQL | 未采集 | 骨架化 SQL + 脱敏参数 |
| 源码定位 | 无 | `symbol` 主键 + 守护进程静态解析 |
| 存储 | JSONL 文件 | 内存环形缓冲 |
