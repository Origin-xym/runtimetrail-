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

`main` 里：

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
| `XUNJI_RUST_ENTRY` | 空 | 入口，命中时开新轨迹 |
| `XUNJI_RUST_ENTRY_ONLY` | `1` | 只采入口及其下游 |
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
