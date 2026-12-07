# 文档索引

| 文档 | 内容 | 适合谁 |
|---|---|---|
| [`protocol-v1.md`](protocol-v1.md) | 事件协议 v1：事件类型、字段、脱敏、折叠、会话规则 | 改探针 / Agent / 守护进程 |
| [`接入指南.md`](接入指南.md) | 桌面端打开即接入的完整流程，以及守护进程、浏览器探针、Java Agent、Node / Python / Go / Rust / C 探针的手动接入命令 | 第一次跑通真实轨迹 |
| [`客户端需求.md`](客户端需求.md) | 桌面客户端需求、验收项、实现备注 | 改桌面 UI / 产品验收 |
| [`开发进度.md`](开发进度.md) | 里程碑、验证记录、已知限制 | 接手开发、判断现状 |
| [`版本档案-0.3.5.md`](版本档案-0.3.5.md) | 当前版本：选中项目自动扫描语言成分，并自动启动 Node / Python / Go / Rust / C 探针 | 新对话快速接手 |
| [`版本档案-0.3.4.md`](版本档案-0.3.4.md) | 新增 Node / Go / Rust / C·C++ 探针，静态索引支持多语言 | 追溯历史 |
| [`版本档案-0.3.3.md`](版本档案-0.3.3.md) | 新增 Python 运行时探针，静态索引支持 `.py` | 追溯历史 |
| [`版本档案-0.3.2.md`](版本档案-0.3.2.md) | 修复 Agent 丢失 `MethodParameters` 导致 Spring `@RequestParam` 500，并保留 Service/Mapper/SQL 轨迹 | 追溯历史 |
| [`发布流程.md`](发布流程.md) | 版本号、Windows 安装包构建、GitHub Releases 自动发布与资产说明 | 发版、排查发布失败 |
| [`screenshots/`](screenshots/) | 客户端界面截图 | README / 发布页配图 |

发布页：[GitHub Releases](../../releases)（Windows 安装包与独立 Agent jar）。

维护约定：

- 协议字段有变化，先改 `protocol-v1.md`，再改代码和测试。
- 每个发版更新 `版本档案-<version>.md`，并在 `开发进度.md` 留一条记录。
- 新增截图前检查是否包含本机绝对路径、用户名、模型 key 或 token 用量。
