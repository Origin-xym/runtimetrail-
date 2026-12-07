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

`xunji_probe_init` 已经注册了 `atexit(xunji_probe_shutdown)`，正常 `return` 退出时也会发出最后一批事件与 `bye`；`shutdown` 内部有幂等保护，重复调用安全。

## 桌面端自动接入（推荐）

装了 0.3.5 及以上的 Windows 客户端后，打开纯 C 单入口项目即可，不用手动加宏：

1. 客户端只读扫描，识别 `.c` / `.cpp` 文件与 `main` 函数、CMake / Make / Meson 构建系统；
2. 把源文件复制到 `%TEMP%\xunji-native-<hash>`，用花括号扫描器在函数体首插 `XUNJI_BEGIN();`，在 `return` 前和函数尾插 `XUNJI_END();`；已有 `XUNJI_BEGIN` / `XUNJI_TRACE` 的函数跳过；
3. `#include "../xunji_probe.h"` 统一改写为 `#include "xunji_probe.h"`，用 `gcc/g++ -static -lws2_32` 编译后运行；
4. 接入向导面板显示 C/C++ 的文件数、入口和运行状态，可单语言重试或停止。

CMake / Make / Meson 工程、C 与 C++ 混编、找不到 `main` 的项目会在面板标为「需手动」，不会误编译。下面的手动步骤适合排障、CI 或不用桌面端的场景。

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
| `XUNJI_NATIVE_ENTRY` | 空 | 入口，命中时开新轨迹；为空时只有根调用开新轨迹，嵌套调用归并到父轨迹 |
| `XUNJI_NATIVE_ENTRY_ONLY` | `1` | 只采入口及其下游；入口为空时不生效 |
| `XUNJI_NATIVE_NAME` | `native` | 探针名 |

## 符号

`<文件名不含扩展名>#<函数名>`，比如 `main#summarize`、`order#list`。

C++ 的 `__func__` 只有方法名，索引里对 `Class::method` 额外注册了裸方法名别名，所以 `order#list` 能跳回 `order.cpp` 的方法声明行。

## 限制

- 桌面端只自动接管「纯 C、单入口、无构建系统」的项目；CMake / Make / Meson 与 C/C++ 混编仍要手动加宏或自行插桩。手动场景想自动，可以给 GCC/Clang 配 `-finstrument-functions`，但拿不到函数名，需要额外的符号解析，暂未内置。
- 一个函数只能有一对 `XUNJI_BEGIN` / `XUNJI_END`；不要跨 `return` 提前退出而不 `XUNJI_END`（C 没有析构）。
- 线程本地栈，跨线程不继承。
- 事件队列固定 256 条，满了直接丢，优先保证业务不被拖慢。
