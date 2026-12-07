# 循迹 Rust 探针

Rust 也是编译型语言，用属性宏给函数加 guard：

```rust
use xunji_probe::trace;

#[trace]
fn summarize(platform: &str) -> i32 {
    load(platform).iter().sum()
}

impl OrderService {
    #[trace]
    fn list(&self, platform: &str) -> i32 { ... }
}
```

## 桌面端自动接入（推荐）

装了 0.3.5 及以上的 Windows 客户端后，打开 crate 根目录即可，不用手动改 `Cargo.toml` 和源码：

1. 客户端只读扫描，识别 `Cargo.toml` 里的 `[package]` 与 bin 目标；workspace 根目录没有 `[package]` 时不会自动跑，需要打开具体 crate；
2. 把 crate 复制到 `%TEMP%\xunji-rust-<hash>`（排除 `target` 等目录），在副本的 `Cargo.toml` 里把 `xunji-probe` 依赖**替换**为探针的绝对路径；
3. 给副本里所有 `fn` 插入 `#[trace]` 并补 `use xunji_probe::trace;`，再用 `cargo run` 运行；
4. `CARGO_TARGET_DIR` 指向临时目录，不污染原项目的 `target`；接入向导面板显示 Rust 的文件数、入口和运行状态，可单语言重试或停止。

需要本机已装 Rust（客户端会自动找 `cargo.exe`；rustup shim 布局会补 `CARGO_HOME` / `RUSTUP_HOME`）。同步函数最准确，`async fn` 仍受线程本地栈限制。下面的手动步骤适合排障、CI 或不用桌面端的场景。

手动接入时，`main` 里：

```rust
fn main() {
    xunji_probe::hello();
    // ...
    xunji_probe::flush();
}
```

## 作为本地 crate 引入

```toml
[dependencies]
xunji-probe = { path = "D:/path/to/runtimetrail/packages/rust-probe/xunji" }
```

宏在 `xunji-probe` 里已经 `pub use`，直接用 `#[xunji_probe::trace]` 或 `use xunji_probe::trace;` 均可。

仓库自带 `.cargo/config.toml` 指向 rsproxy 镜像；不在国内或想走官方源，删掉该文件即可。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `XUNJI_RUST_ENABLE` | `1` | 设 `0` 关闭 |
| `XUNJI_DAEMON` | `http://127.0.0.1:9527` | 守护进程地址 |
| `XUNJI_RUST_ENTRY` | 空 | 入口，命中时开新轨迹；为空时只有根调用开新轨迹，嵌套调用归并到父轨迹 |
| `XUNJI_RUST_ENTRY_ONLY` | `1` | 只采入口及其下游；入口为空时不生效 |
| `XUNJI_RUST_NAME` | `rust` | 探针名 |
| `XUNJI_RUST_PROBE_ID` | `rs-<pid>` | 探针 id |

## 符号

- 自由函数：`src/main.rs#summarize` → 运行时裁掉 `.rs`，索引里对应 `src/main#summarize`
- 方法：`src/service/order.rs.OrderService#list`

`file!()` 给的是相对 crate 根的路径，静态索引会按末尾 1~3 段做别名匹配，所以 crate 放在子目录也能命中。

## 限制

- 用线程本地栈保存 trace/span。同步代码准确；`async` 任务在同一线程交替执行时会串栈，多线程 runtime 下更明显。异步服务建议只在同步函数上打 `#[trace]`，或后续接 `tokio::task_local`。
- 需要显式加 `#[trace]`，没有编译期全局插桩。
- 只上报函数进出，参数和返回值不采集。
