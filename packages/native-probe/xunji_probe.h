/*
 * 循迹 C / C++ 探针（头文件）。
 *
 * C 没有运行时字节码注入，这里用「函数级宏 + 轻量上报」的方式：
 *
 *   #include "xunji_probe.h"
 *   void foo(void) {
 *       XUNJI_BEGIN();
 *       ...
 *       XUNJI_END();
 *   }
 *
 * C++ 可以直接用 RAII：
 *
 *   void foo() {
 *       XUNJI_TRACE();
 *       ...
 *   }
 *
 * 编译时把 xunji_probe.c 一起编进来（Windows 需链接 ws2_32）。
 */
#ifndef XUNJI_PROBE_H
#define XUNJI_PROBE_H

#ifdef __cplusplus
extern "C" {
#endif

typedef struct xunji_frame {
    const char *file;
    const char *fn;
    unsigned long long start_us;
    int active;
    struct xunji_frame *prev;
} xunji_frame;

/* 启动/停止上报；init 可重复调用，内部只生效一次。 */
void xunji_probe_init(void);
void xunji_probe_shutdown(void);

int xunji_enter(xunji_frame *f, const char *file, const char *fn);
void xunji_leave(xunji_frame *f, const char *err);

/* 手动打点，适合没有函数边界的逻辑段。 */
void xunji_span_begin(const char *name);
void xunji_span_end(const char *name);

#ifdef __cplusplus
}
#endif

/* 宏里用拼接避免和业务变量重名 */
#define XUNJI_BEGIN()                          \
    xunji_frame _xunji_frame;                  \
    xunji_enter(&_xunji_frame, __FILE__, __func__)

#define XUNJI_END() xunji_leave(&_xunji_frame, NULL)

#define XUNJI_END_ERR(err) xunji_leave(&_xunji_frame, (err))

#ifdef __cplusplus
namespace xunji {
struct Guard {
    xunji_frame frame;
    Guard(const char *file, const char *fn) {
        frame.file = file;
        frame.fn = fn;
        frame.prev = nullptr;
        frame.active = 0;
        frame.start_us = 0;
        xunji_enter(&frame, file, fn);
    }
    ~Guard() { xunji_leave(&frame, nullptr); }
};
}  // namespace xunji

#define XUNJI_TRACE() xunji::Guard _xunji_guard(__FILE__, __func__)
#endif

#endif /* XUNJI_PROBE_H */
