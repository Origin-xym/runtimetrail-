# 循迹 Xunji

> 循着真实执行轨迹读代码。
>
> English: **RuntimeTrail** · [English README](README.en.md)
>
> GitHub: <https://github.com/Origin-xym/runtimetrail->

用户用 AI 写完一个功能，点一下、搜一次，循迹把这次操作**真实触发**的函数调用链按发生顺序展开，并定位到源码行。不是静态分析猜路径，而是运行时探针记录事实。

同时也提供 Windows 桌面客户端：先静态读代码、问 AI，需要时再接上真实轨迹。见 [`packages/desktop`](packages/desktop/README.md)。

## 下载

Windows 安装包和独立 Java Agent 发布在 [GitHub Releases](../../releases)。安装包不提交进 Git；推送 `v*` 标签后由 GitHub Actions 自动构建并附加到 Release。

## 桌面端：打开项目即接入

安装并打开循迹后，选择一个项目根目录即可，不再需要逐条复制命令：

1. 自动扫描项目语言成分：Node / Python / Go / Rust / C / C++ / Java 的文件数、角色与入口；
2. 自动启动本机守护进程，并把项目设为源码工作区；
3. 自动识别 Vite 前端，用带浏览器探针的启动器起 dev server；
4. 对能自动运行的语言，在临时副本里注入探针并启动（Node `--require`、Python `PYTHONPATH`、Go AST 插桩、Rust `#[trace]`、C/C++ 宏插桩），不改项目源码；接入页显示每种语言的状态，可单独重试或停止；
5. 若 Java 后端未运行，按可执行 jar → Maven wrapper → Gradle wrapper 自动启动；持续扫描项目根目录下的 Java 进程，发现后端 JVM 后自动附加 Agent；
6. 后端端口进入监听后自动打开前端页面；停止接入只结束客户端自己拉起的后端，手动启动的进程保留。

依赖未安装时会提示一次「安装依赖并启动」，不会偷偷改项目的 lockfile。CMake / Make / Meson 工程、C 与 C++ 混编等暂不自动编译的工程，会在语言成分面板标为「需手动」并给出原因。原有手动命令收进「接入向导 → 高级」，只用于排障。

## 五层结构

```
浏览器 / JS / Java / Python / Node / Go / Rust / C·C++ 探针  →  守护进程 127.0.0.1:9527  →  VS Code 插件 / 桌面客户端  →  大模型讲解
      （事实）                  （切分 / 折叠 / 索引）        （时间轴 / 跳源码）              （分层解释）
```

- **探针**：浏览器 JS 探针 + Java Agent + Python / Node / Go / Rust / C·C++ 探针，分别采集用户操作、HTTP、服务端入口、方法调用、SQL；MyBatis `<foreach>` 会展开成实际参数值。跨语言统一用 `X-Xunji-Trace-Id` 头传播，Python 的 httpx、Node 的 http/fetch、Go 的 RoundTripper 都会带入同一条轨迹。
- **守护进程**：按 `traceId` 切会话，按 `parentSpanId` 重建调用树，按 `(symbol, parentSymbol)` 折叠循环，静态索引补文件行号；面板支持 `/#trace=<id>` 深链。
- **VS Code 插件**：侧边栏时间轴，点击任意一步跳到源码；可复制讲解提示词或调用 VS Code 语言模型。
- **桌面客户端**：打开本地项目或 Git 克隆，文件树 + 只读源码 + AI 导读；打开项目后自动启动守护进程、带探针的 Vite，自动启动或附加 Java 后端 JVM，端口就绪后打开前端页面。
- **大模型讲解**：功能概述 → 步骤 → 关键函数；输入只包含真实执行到的路径和源码位置。

协议以 [`docs/protocol-v1.md`](docs/protocol-v1.md) 为准。

## 当前状态

| 模块 | 状态 |
|---|---|
| `@xunji/protocol` 协议包 | 完成，单测 14 项；仓库 `npm test` 17/17 |
| `@xunji/daemon` 守护进程 | 完成，集成测试 3 项；面板 + 内置演示页 |
| `@xunji/probe-web` 浏览器探针 v3 | 完成，已通过内置演示页 E2E |
| `xunji-agent` Java Agent | 完成，已在真实 Spring Boot + MyBatis 项目跑通 |
| `xunji-py-probe` Python 探针 | 完成；基于 `sys.monitoring`，已在常驻采集器验证 |
| `xunji-node-probe` Node 探针 | 完成；`--require` 预加载，已在示例项目跑通 4 步调用链 |
| `xunji-go-probe` Go 探针 | 完成；运行时库 + AST 插桩工具，示例项目命中 2 步行号 |
| `xunji-rust-probe` Rust 探针 | 完成；`#[trace]` 属性宏 + thread_local 栈 |
| `xunji-native-probe` C/C++ 探针 | 完成；`XUNJI_BEGIN/END` 宏 + C++ RAII |
| `xunji-vscode` VS Code 插件 | 完成；时间轴 / 跳源码 / 复制提示词 / 可选 `vscode.lm`；Extension Host 冒烟与 1.149.0 真机回归均通过 |
| `@xunji/desktop` 桌面客户端 | 完成；项目阅读 / AI 导读 / 轨迹台 / 本机 Agent（CodeBuddy / 豆包 CLI）/ 语言成分扫描 + 五语言自动接入 / NSIS 安装包，内置守护进程与 Agent |
| 大模型讲解 | 插件内可选接入 + 提示词降级；桌面端支持任意 OpenAI 兼容接口，尚未做专门的讲解质量评测 |

## 快速开始

### 1. 构建

```bash
cd path/to/runtimetrail
npm install
npm run build
npm run agent:build
```

> Windows 上重建 Agent 前先停掉正在使用 `xunji-agent.jar` 的 JVM，否则 Maven clean 会因文件锁失败。开发期可以只 `package` 不 `clean`，但改过代码后建议停进程再全量构建。

产物：

- `packages/protocol/dist/`
- `packages/daemon/dist/`
- `packages/agent-java/target/xunji-agent.jar`
- `packages/vscode-xunji/out/`（需 `npm run build:ext`）

### 2. 启动守护进程

```bash
npm start -- --port 9527 --workspace "D:\path\to\your-project"
```

打开：

- 调试面板：<http://127.0.0.1:9527/>
- 内置演示：<http://127.0.0.1:9527/demo>
- 健康检查：<http://127.0.0.1:9527/v1/health>

守护进程只监听本机，事件只在内存里，重启即丢。

### 3. 接入前端（Vite）

方式 A：项目 `vite.config.js` 里加插件

```js
import { xunjiProbe } from './path/to/runtimetrail/packages/probe-web/vite-plugin.mjs'

export default defineConfig({
  plugins: [vue(), xunjiProbe({ daemonUrl: 'http://127.0.0.1:9527' })]
})
```

方式 B：不改项目配置，用启动器

```bash
node packages/probe-web/dev-with-probe.mjs "D:\path\to\your-project\frontend"
# 可选环境变量
# XUNJI_PORT=5174
# XUNJI_PROXY_TARGET=http://127.0.0.1:8082
# XUNJI_DAEMON=http://127.0.0.1:9527
```

探针脚本由守护进程 `GET /v1/probe.js` 下发，注入方式与上报协议解耦。

### 4. 接入后端（Java Agent）

```bash
java -javaagent:D:/path/to/runtimetrail/packages/agent-java/target/xunji-agent.jar=scope=com.example,daemon=http://127.0.0.1:9527,sqlParams=on \
  -jar target/your-app.jar \
  --server.port=8082
```

Agent 参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `scope` | 必填（示例 `com.example`） | 包前缀，`;` 分隔多个；为空时不插桩业务方法；`ALL` 仅用于测量噪音 |
| `daemon` | `http://127.0.0.1:9527` | 守护进程地址 |
| `sqlParams` | `on` | `off` 只报 SQL 骨架，不报参数 |
| `dbKind` | `mysql` | SQL 方言标签 |
| `trivial` | `false` | 是否采集 getter/setter 等样板方法 |
| `probeId` | `jvm-<pid>` | 探针实例标识 |

> **不要**在 `-javaagent` 参数里放中文路径或中文配置，JVM 会按 GBK 解码损坏；daemon URL、scope 都是 ASCII。Agent jar 路径本身可以是中文。

### 5. 接入 Python（3.12+）

把探针目录加进 `PYTHONPATH`，解释器启动时自动 import `sitecustomize`，不改业务代码：

```bash
PYTHONPATH=/path/to/runtimetrail/packages/py-probe \
XUNJI_PY_ENABLE=1 \
XUNJI_PY_ROOTS=/path/to/your-project \
python your_entry.py
```

Windows PowerShell：

```powershell
$env:PYTHONPATH = "D:\path\to\runtimetrail\packages\py-probe"
$env:XUNJI_PY_ENABLE = "1"
$env:XUNJI_PY_ROOTS = "D:\path\to\your-project"
$env:XUNJI_PY_ENTRY = "CollectorScheduler#run_once"
python your_entry.py
```

`XUNJI_PY_ENTRY` 是业务轮次入口：命中时切断旧 trace、开启新轨迹，常驻服务因此每轮一条轨迹，启动阶段不会灌进来。只采 `XUNJI_PY_ROOTS` 内的函数，`site-packages` 与 `.venv` 自动跳过。详见 [`packages/py-probe/README.md`](packages/py-probe/README.md)。

### 6. 接入 Node / Go / Rust / C·C++

```powershell
# Node：预加载，不改代码
$env:NODE_OPTIONS = '--require "D:\...\packages\node-probe\register.cjs"'
$env:XUNJI_NODE_ROOTS = "D:\your-project"
node app.js

# Go：插桩工具 + 运行时库
go mod edit -replace=xunji-probe=D:\...\packages\go-probe
go run xunji-probe/cmd/xunji-instrument -dir ./internal -probe xunji-probe/xunji

# Rust：属性宏
# #[xunji_probe::trace] 标在函数 / 方法上，main 里 hello() / flush()

# C/C++：宏
# XUNJI_BEGIN(); ... XUNJI_END();  并链接 xunji_probe.c（Windows 加 -lws2_32）
```

四者都支持 `XUNJI_*_ENTRY` 指定轮次入口、`XUNJI_DAEMON` 指定守护进程。桌面端打开项目时会自动扫描并启动这几种语言，无需执行上面的命令；逐项说明见 [`docs/接入指南.md`](docs/接入指南.md) 3.8–3.11 与各探针 README。

### 7. 运行 VS Code 插件

```bash
npm run build:ext
```

用 VS Code 打开 `packages/vscode-xunji`，按 `F5` 启动 Extension Development Host。默认连接 `http://127.0.0.1:9527`。

### 8. 运行桌面客户端

```bash
npm run client
# 或构建 Windows 安装包
npm run pack:win
```

客户端可以代管守护进程、打开本地项目或克隆 Git 仓库、配置 OpenAI 兼容模型，接入本机 CodeBuddy / 豆包 CLI，源码按语言语法高亮，选中代码右键让 AI 解释，并在项目阅读与运行轨迹之间跳转。轨迹台默认隐藏孤立输入与后台定时任务，只保留有实际请求或后端调用的功能轨迹，可一键显示全部。详见 [`packages/desktop/README.md`](packages/desktop/README.md)。

## 验证

```bash
npm test                 # 协议 + 守护进程单测
npm run e2e:demo         # 内置演示页浏览器链路（需先启动守护进程）
npm run e2e:game         # 真实 Spring Boot + MyBatis 链路（需 8082 + 5174 + 守护进程）
npm run client           # 启动 Windows 桌面客户端（开发态）
```

`e2e:game` 覆盖：页面加载 → 翻页 → 输入搜索 → 勾选折扣 → 最低价，校验浏览器探针 + Java Agent 跨进程调用树、源码行号、SQL 与折叠。

## 真实项目没反应，先查这三处

`/demo` 有数据，只能说明守护进程活着；demo 事件是守护进程内置生成的，不经过真实前端和后端。真实项目要同时满足：

1. **页面注入的是循迹探针**：HTML 里应出现 `http://127.0.0.1:9527/v1/probe.js` 和 `window.__XUNJI_CONFIG__`。如果只有旧工程的 `/__probe.js`，事件会走旧上报通道，循迹面板收不到。
2. **Java 启动日志有 Agent**：stderr 应出现 `[xunji] agent loaded` 和 `[xunji] bytebuddy installed`；普通 `java -jar` 不会自动挂 Agent。
3. **守护进程能看到两类探针**：`GET /v1/status` 的 `probes` 里应同时有 `js-*` 和 `jvm-*`。只有 `demo-jvm` 说明真实后端没接进来。

正确启动示例（不改业务代码）：

```bash
# 前端：必须用循迹启动器，不能用原来的 npm run dev
XUNJI_PORT=5175 XUNJI_PROXY_TARGET=http://127.0.0.1:8082 \
  node packages/probe-web/dev-with-probe.mjs "D:\path\to\your-project\frontend"

# 后端：必须带 -javaagent
java -javaagent:D:/path/to/runtimetrail/packages/agent-java/target/xunji-agent.jar=scope=com.example,daemon=http://127.0.0.1:9527,sqlParams=on \
  -jar D:\path\to\your-backend\target\your-app.jar \
  --server.port=8082
```

## 目录

```
runtimetrail/
├─ packages/
│  ├─ protocol/       事件类型、校验、符号归一、折叠、会话规则
│  ├─ daemon/         HTTP API、内存存储、路径重建、静态索引、面板、演示页
│  ├─ probe-web/      浏览器探针 probe.js + Vite 插件 + 零侵入启动器
│  ├─ py-probe/       Python 探针（sys.monitoring + PYTHONPATH 注入）
│  ├─ node-probe/     Node 探针（--require 预加载 + Module._load 包装）
│  ├─ go-probe/       Go 探针（运行时库 + AST 插桩工具）
│  ├─ rust-probe/     Rust 探针（#[trace] 属性宏 + 运行时 crate）
│  ├─ native-probe/   C/C++ 探针（宏 + socket 上报）
│  ├─ agent-java/     Java Agent（ByteBuddy + MyBatis SQL）
│  ├─ vscode-xunji/   VS Code 插件
│  └─ desktop/        Electron 桌面客户端（项目阅读 / AI 导读 / 轨迹 / 语言成分扫描 / 自动接入）
├─ scripts/           e2e-demo.mjs / e2e-game.mjs
├─ docs/              协议、接入指南、开发进度、版本档案、截图
├─ package.json       npm workspaces 根清单
└─ tsconfig.base.json 共享 TypeScript 配置
```

## 边界与隐私

- 守护进程只监听 `127.0.0.1`，不暴露到局域网。
- 事件不落盘；导出 JSONL 是显式操作。
- 仓库不保存 Agent 登录态或账号密码：CodeBuddy / 豆包的登录凭据在各自 CLI 用户目录（例如 `C:\Users\<你>\.codebuddy`），桌面配置在 `%APPDATA%\Xunji\config.json`，都不在源码目录；模型 API Key 只保存 `safeStorage` 密文。
- Agent 按参数名脱敏：`password / pwd / pass / secret / token / authorization / cookie / idcard / phone / mobile / email / bankcard / cvv`。
- 复杂对象只记 `<类名>`，不调用 `toString()`。
- SQL 使用 MyBatis 的 `?` 占位骨架，参数单独上报，可 `sqlParams=off` 关闭。
- `scope` 是硬性前提：`ALL` 会插桩 Spring Boot 类加载器，单请求可能产生上百万事件。

## 已知限制

- MyBatis-Plus `BaseMapper` 继承来的方法（如 `GameTypeMapper#selectList`）没有项目内方法声明，静态索引会退到接口/类声明行，并在节点说明里标注「继承方法」。
- 异步传播覆盖 `ThreadPoolTaskExecutor`；`CompletableFuture.runAsync` 使用公共 ForkJoinPool，仍未自动传播。业务侧可显式使用 `TraceContext.wrap(...)`，或在提交任务时传入包装后的 `Executor`。
- VS Code 插件的 `vscode.lm` 通道取决于用户安装的模型；没有可用模型时自动降级为复制提示词。
- 静态索引是轻量词法扫描，不是完整编译器前端；泛型/多行声明已覆盖，但 Lombok 生成的方法没有源码行，只能退到类声明行。
- Python 探针需要 3.12+ 的 `sys.monitoring`；`asyncio.create_task` 新开的任务暂不继承父 trace，`XUNJI_PY_ENTRY` 才会给它开新轨迹。
- Node 探针只覆盖 CommonJS `require`，ESM 的具名导入不经过 `Module._load`；只采集导出函数和类原型方法。
- 桌面端自动接入只覆盖「有明确入口」的语言工程；CMake / Make / Meson 的 C/C++ 工程、C 与 C++ 混编、Rust workspace 根目录会在接入页标为「需手动」，需要按文档手动接入。
- Go 探针只插桩带 `context.Context` 的函数；Rust 探针的 thread_local 栈在 `async` 任务间会串上下文，异步函数建议改用手动 `enter`。C/C++ 手动接入时需要自己加 `XUNJI_BEGIN/END`；桌面端只对纯 C 单入口项目自动插桩。
- 桌面端自动启动 Java 后端只支持可执行 jar、Maven wrapper、Gradle wrapper；不启动 Redis / 数据库等外部依赖，也不会执行项目自带的 `start.ps1`（避免与客户端 Vite 冲突）。
- VS Code 插件的 TreeView 已在 1.149.0 真机验证轨迹列表、逐层展开、点击跳源码和状态栏；`vscode.lm` 模型讲解取决于本机模型，未做专门质量评测。

细节见 [`docs/接入指南.md`](docs/接入指南.md)、[`docs/开发进度.md`](docs/开发进度.md) 和 [`docs/版本档案-0.3.12.md`](docs/版本档案-0.3.12.md)。

## 参与贡献

- 文档索引：[`docs/README.md`](docs/README.md)
- 发布流程：[`docs/发布流程.md`](docs/发布流程.md)
- 贡献指南：[`CONTRIBUTING.md`](CONTRIBUTING.md)
- 安全策略与数据边界：[`SECURITY.md`](SECURITY.md)
- English overview：[`README.en.md`](README.en.md)

## License

MIT。见 [`LICENSE`](LICENSE)。

