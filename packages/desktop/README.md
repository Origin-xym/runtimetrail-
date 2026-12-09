# 循迹桌面客户端

面向个人开发者的 Windows 桌面端「AI 代码导读台」：打开自己用 AI 写的项目，或刚拉进本地的开源项目，先用静态 AI 导读建立代码地图；需要证据时，再接上运行轨迹，看请求实际走了哪条路。

![项目阅读](../../docs/screenshots/客户端-项目阅读.jpg)
![智能体](../../docs/screenshots/客户端-智能体.jpg)
![右键解释](../../docs/screenshots/客户端-右键解释.jpg)
![右键解释回答](../../docs/screenshots/客户端-右键解释回答.jpg)
![代码高亮](../../docs/screenshots/客户端-代码高亮.jpg)

## 当前能力

- **打开本地项目**：选择目录、最近项目、技术栈识别、入口建议。
- **Git 导入**：支持 GitHub / Gitee 的 http(s) / ssh 地址浅克隆；本机需安装 Git。
- **代码阅读**：文件树、路径筛选、只读源码、行号定位、语法高亮（Java/TS/JS/JSON/SQL/Python/HTML/CSS 等）、在 VS Code 中打开；选中代码右键可直接让 AI 解释，未选中时右键当前行解释单行。
- **AI 导读**：OpenAI 兼容接口，或本机已登录的 CodeBuddy / 豆包 CLI Agent；流式回答；回答中的 `相对路径:行号` 可点击跳转；未配置时可复制带项目上下文的提示词。
- **智能体**：添加、测试、切换、删除本机 CLI Agent；卡片显示实际模型、输入/输出 token、credits 或单次费用；CodeBuddy 使用只读计划模式并禁用工具，豆包使用 `ask_always` 权限策略。
- **运行轨迹**：启动/停止客户端托管的守护进程、切换工作区、查看轨迹树、节点参数/SQL/源码位置、导出 JSONL。列表默认隐藏孤立输入与后台定时任务，只保留有实际请求或后端调用的功能轨迹，可一键显示全部。
- **打开即接入**：打开项目后先扫描语言成分（Node / Python / Go / Rust / C / C++ / Java 的文件数、角色、入口），自动启动守护进程、带浏览器探针的 Vite，并在临时副本里注入探针启动能自动运行的语言；Java 后端未运行时按可执行 jar → Maven wrapper → Gradle wrapper 自动拉起，扫描到 JVM 后附加 Agent，端口就绪再打开前端页面。接入页实时显示状态与日志；手动命令收进「高级」排障区。
- **接入向导**：自动接入面板显示守护进程、前端探针、Java Agent 三步状态，以及语言成分面板（每种语言的文件数、入口、运行状态、需手动原因）和动态追加的语言探针步骤；支持单语言重试 / 停止，自动识别 `frontend` 等前端子目录与 Maven/Gradle 后端 JAR、包前缀，不改项目启动脚本。
- **设置**：主题、守护进程端口/地址、模型配置、API Key 加密存储、连接测试。

## 开发与运行

要求：Node.js >= 20、Windows 10/11。

```powershell
cd path/to/runtimetrail
npm install
npm run client
```

开发态带 DevTools：

```powershell
npm run client:dev
```

## 构建 Windows 安装包

从仓库根目录执行：

```powershell
npm run pack:win
```

产物：`packages\desktop\release\RuntimeTrail-Setup-0.3.10.exe`。

推送 `v*` 标签后，GitHub Actions 会重新构建安装包并上传到 Releases；本地 `release\` 目录不进入 Git。

打包会把以下运行时一并放进 `resources/`：

- `daemon/`：守护进程 `dist`、`package.json`，以及它依赖的 `@xunji/protocol`；
- `probe-web/`：浏览器探针与零侵入 Vite 启动器；
- `agent-java/xunji-agent.jar`：Java Agent；
- `demo/sources/`：内置演示源码（用于 `/demo`）。

## 目录

```
src/main/main.cjs      主进程：配置、项目、文件树、源码、克隆、守护进程、AI 代理
src/main/agents.cjs    本机 Agent：命令解析、CodeBuddy stream-json、token/credits
src/main/languages.cjs 项目语言成分扫描：入口、角色、能否自动接入
src/main/lang-run.cjs  五语言自动启动器：临时副本注入探针并运行
src/main/preload.cjs   contextBridge：window.xunji
src/renderer/          HTML / CSS / 原生 ES Modules 渲染层
  js/pages/            项目阅读、运行轨迹、智能体、接入向导、设置
build/icon.png         应用图标源文件
```

## 数据与隐私

- 配置写入 `%APPDATA%\Xunji\config.json`。
- API Key 使用 Electron `safeStorage` 加密，渲染层只能拿到 `hasKey`，读不到明文。
- 源码只在本机读取；点击发送时，当前文件节选、文件树和项目信息会发给你配置的模型服务，或交给本机 CLI Agent 处理。
- 本机 Agent 不保存账号密码；CodeBuddy / 豆包的登录态、账号和剩余额度由各自产品管理。CodeBuddy 默认禁用全部工具，豆包使用 `ask_always` 授权策略。

## 开源与账号安全

- 仓库不包含 Agent 登录态：CodeBuddy / 豆包的账号、Cookie、OAuth token 在各自 CLI 的用户目录，不在本仓库。
- 客户端配置在 `%APPDATA%\Xunji\config.json`，只保存 Agent 的 id、名称、类型、命令和模型；不保存 Agent 账号密码或登录 token。模型 API Key 用 `safeStorage` 加密，仓库内也没有明文 Key。
- 开源前仍建议扫一遍 `docs/screenshots`：截图可能包含本机用户名、项目路径或 token 用量；这些不是登录凭据，但可按需打码。
- `.gitignore` 已排除 `.env*`、证书/私钥、本机配置和 `packages/desktop/release/` 构建产物，避免误提交。

## 首版边界

- 只发布 Windows；编辑器跳转优先 VS Code（也保留 `idea:` 链接能力）。
- Java/Spring 有静态索引与 Agent 深度接入；Vue/React/TS 以文件树与 AI 导读为主。
- Python / Go / Rust / C·C++ 已做入口识别与自动接入；有构建系统或混编的工程会标为「需手动」。
- 不自动改写项目启动脚本；语言探针在临时副本中注入，前端用独立启动器注入探针，Java 后端优先自动附加已运行的 JVM，不替用户启动后端。
- 前端依赖未安装时不偷偷改 lockfile，接入页给一次「安装依赖并启动」按钮；语言工程缺少依赖时只在日志里报错。
- 守护进程轨迹只存内存，重启即丢；需要留档时用「导出 JSONL」。

## 相关文档

- 需求基线：`../../docs/客户端需求.md`
- 版本档案与迭代交接：`../../docs/版本档案-0.3.10.md`
- 守护进程/协议说明：`../../README.md`
- 接入指南：`../../docs/接入指南.md`


