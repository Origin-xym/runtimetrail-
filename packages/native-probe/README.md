# 循迹 C / C++ 探针

C/C++ 没有运行时注入，这里用「函数宏 + 轻量 socket 上报」：

```c
#include "xunji_probe.h"

void load(const char *platform) {
    XUNJI_BEGIN();
    // ...
    XUNJI_END();
}
```

C++ 可以用 RAII：

```cpp
#include "xunji_probe.h"

void OrderService::list(const char *platform) {
    XUNJI_TRACE();
    // ...
}
```

`main` 里：

```c
int main(void) {
    xunji_probe_init();
    // ...
    xunji_probe_shutdown();
}
```

## 编译

把 `xunji_probe.c` 和业务源码一起编。Windows 需要 winsock，建议加 `-static` 免去分发 `libgcc_s_seh-1.dll`：

```powershell
gcc main.c xunji_probe.c -static -lws2_32 -o app.exe
```

Linux / macOS：

```bash
cc main.c xunji_probe.c -o app
```

C++ 用 `g++` 编示例、`xunji_probe.c` 仍按 C 编：

```powershell
g++ example\main.cpp xunji_probe.c -I. -static -lws2_32 -o appcpp.exe
```

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `XUNJI_NATIVE_ENABLE` | `1` | 设 `0` 关闭 |
| `XUNJI_DAEMON` | `http://127.0.0.1:9527` | 守护进程地址 |
| `XUNJI_NATIVE_ENTRY` | 空 | 入口，命中时开新轨迹 |
| `XUNJI_NATIVE_ENTRY_ONLY` | `1` | 只采入口及其下游 |
| `XUNJI_NATIVE_NAME` | `native` | 探针名 |

## 符号

`<文件名不含扩展名>#<函数名>`，比如 `main#summarize`、`order#list`。

C++ 的 `__func__` 只有方法名，索引里对 `Class::method` 额外注册了裸方法名别名，所以 `order#list` 能跳回 `order.cpp` 的方法声明行。

## 限制

- 必须手动加宏，没有编译期自动插桩。想自动，可以给 GCC/Clang 配 `-finstrument-functions`，但拿不到函数名，需要额外的符号解析，暂未内置。
- 一个函数只能有一对 `XUNJI_BEGIN` / `XUNJI_END`；不要跨 `return` 提前退出而不 `XUNJI_END`（C 没有析构）。
- 线程本地栈，跨线程不继承。
- 事件队列固定 256 条，满了直接丢，优先保证业务不被拖慢。
