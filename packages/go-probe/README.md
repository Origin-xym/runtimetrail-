# 循迹 Go 探针

Go 编译成原生码，没有 `-javaagent` 那种运行时注入。这里给两条路：

1. **自动插桩**：`xunji-instrument` 用 `go/ast` 给带 `context.Context` 的函数插入 `Enter` / `defer`。
2. **手动埋点**：直接调 `xunji.Enter(ctx, "pkg#Func")`。

## 桌面端自动接入（推荐）

装了 0.3.5 及以上的 Windows 客户端后，打开项目根目录即可，不用复制下面的命令：

1. 客户端只读扫描项目，识别 `package main` 目录、`main.go` 与 `go.mod`；
2. 把 `.go` 文件和 `go.mod` / `go.sum` 复制到 `%TEMP%\xunji-go-<hash>`，先用 `go build -o` 编译一次 `xunji-instrument`，再对副本插桩；
3. 在副本里 `go mod edit -replace=xunji-probe=<go-probe>` 并 `go run`，**原项目目录不会被改动**；
4. 接入向导的「语言成分」面板显示 Go 的文件数、入口和运行状态，失败时可单语言重试或停止。

需要本机已装 Go（客户端会自动找 `go.exe`，找不到时面板标为「需手动」）。下面的手动步骤适合排障、CI 或不用桌面端的场景。

## 接入

```powershell
# 1. 把探针模块挂进项目
go mod edit -require=xunji-probe@v0.0.0
go mod edit -replace=xunji-probe=D:\path\to\runtimetrail\packages\go-probe

# 2. 插桩（只处理带 context.Context 的函数）
go run xunji-probe/cmd/xunji-instrument -dir ./internal -probe xunji-probe/xunji

# 3. 运行
$env:XUNJI_GO_ENTRY = "summarize"
go run .
```

插桩后的函数头：

```go
func summarize(ctx context.Context, platform string) int {
    ctx, _xunjiSpan := xunji.Enter(ctx, "main#summarize")
    defer _xunjiSpan(nil)
    ...
}
```

`main` 里记得 `defer xunji.Exit()`，否则进程退出前最后一批事件可能来不及发。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `XUNJI_GO_ENABLE` | `1` | 设 `0` 关闭 |
| `XUNJI_DAEMON` | `http://127.0.0.1:9527` | 守护进程地址 |
| `XUNJI_GO_ENTRY` | 空 | 入口，命中时开新轨迹；为空时只有根调用开新轨迹，嵌套调用归并到父轨迹 |
| `XUNJI_GO_ROOTS` | 空 | 采集范围，多个用 `;` 分隔；空表示不过滤 |
| `XUNJI_GO_ENTRY_ONLY` | `1` | 只采入口及其下游；入口为空时不生效 |
| `XUNJI_GO_NAME` | `go` | 探针名 |
| `XUNJI_GO_MAX_EVENTS` | `6000` | 单条轨迹事件上限 |

## HTTP 传播

```go
mux.Handle("/api/", xunji.Middleware(handler))   // 接住上游 trace 头
client := xunji.Client(&http.Client{})            // 出站自动带 trace 头
```

## 限制

- 没有 `context.Context` 参数的函数不插桩：Go 没有线程本地存储，硬塞全局变量会串 trace。
- 插桩工具只改函数头两行，不处理 `defer` 里的命名返回值；错误信息需要手动 `xunji.Enter(...)` 后自己 `end(err)`。
- 反射调用、`go func(){}` 里的新 goroutine 需要把 ctx 显式传进去才会继承。
