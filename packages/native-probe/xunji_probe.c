/*
 * 循迹 C / C++ 探针实现。
 *
 * 设计取舍：
 *  - 不依赖第三方库；Windows 用 winsock，POSIX 用 BSD socket。
 *  - 事件先在内存里攒批，满 20 条或距上次发送超过 200ms 才 POST。
 *  - 线程本地保存当前 trace/span，跨线程不继承（和 Python 探针的限制一致）。
 *  - 符号格式：`<文件名不含扩展名>#<函数名>`，与静态索引的相对路径别名对齐。
 */
#include "xunji_probe.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef _WIN32
#include <process.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#pragma comment(lib, "ws2_32.lib")
typedef SOCKET xunji_socket;
#define XUNJI_INVALID INVALID_SOCKET
#define xunji_close closesocket
#define xunji_getpid _getpid
#else
#include <arpa/inet.h>
#include <netdb.h>
#include <sys/socket.h>
#include <unistd.h>
typedef int xunji_socket;
#define XUNJI_INVALID (-1)
#define xunji_close close
#define xunji_getpid getpid
#endif

#define XUNJI_MAX_SYMBOL 256
#define XUNJI_BATCH 20
#define XUNJI_QUEUE 256
#define XUNJI_EVENT_MAX 1024

typedef struct {
    int enabled;
    int entry_only;
    char host[128];
    int port;
    char probe_id[64];
    char probe_name[64];
    char entries[512];
} xunji_config;

typedef struct {
    char trace_id[32];
    char span_id[32];
    int depth;
} xunji_ctx;

static xunji_config g_cfg;
static int g_inited = 0;
static int g_stopped = 0;
static long long g_seq = 0;
static long long g_start_ms = 0;
static long long g_dropped = 0;

#if defined(_MSC_VER)
static __declspec(thread) xunji_ctx g_ctx;
#else
static __thread xunji_ctx g_ctx;
#endif

static char g_queue[XUNJI_QUEUE][XUNJI_EVENT_MAX];
static int g_queue_len = 0;
static long long g_last_flush_ms = 0;
static volatile int g_lock = 0;

#ifdef _WIN32
static long long now_ms(void) {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    unsigned long long t = ((unsigned long long)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
    return (long long)(t / 10000ULL) - 11644473600000LL;
}

static long long mono_us(void) {
    static LARGE_INTEGER freq;
    static int ready = 0;
    if (!ready) {
        QueryPerformanceFrequency(&freq);
        ready = 1;
    }
    LARGE_INTEGER c;
    QueryPerformanceCounter(&c);
    return (long long)((c.QuadPart * 1000000LL) / freq.QuadPart);
}
#else
static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static long long mono_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}
#endif

static unsigned long long g_rng = 88172645463325252ULL;
static unsigned long long next_rand(void) {
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 7;
    g_rng ^= g_rng << 17;
    return g_rng;
}

static void make_id(char *out, size_t cap, char prefix) {
    unsigned long long a = next_rand();
    unsigned long long b = next_rand();
    snprintf(out, cap, "%c%08llx%08llx", prefix, a & 0xffffffffULL, b & 0xffffffffULL);
}

static const char *env_or(const char *name, const char *fallback) {
    const char *v = getenv(name);
    return (v && *v) ? v : fallback;
}

static int env_flag(const char *name, int fallback) {
    const char *v = getenv(name);
    if (!v || !*v) return fallback;
    if (!strcmp(v, "0") || !strcmp(v, "false") || !strcmp(v, "no") || !strcmp(v, "off")) return 0;
    return 1;
}

static void parse_daemon(const char *raw) {
    const char *p = raw;
    if (!strncmp(p, "http://", 7)) p += 7;
    const char *colon = strrchr(p, ':');
    if (colon) {
        size_t n = (size_t)(colon - p);
        if (n >= sizeof(g_cfg.host)) n = sizeof(g_cfg.host) - 1;
        memcpy(g_cfg.host, p, n);
        g_cfg.host[n] = 0;
        g_cfg.port = atoi(colon + 1);
    } else {
        snprintf(g_cfg.host, sizeof(g_cfg.host), "%s", p);
        g_cfg.port = 9527;
    }
    if (g_cfg.port <= 0) g_cfg.port = 9527;
}

static void base_no_ext(const char *file, char *buf, size_t cap) {
    const char *slash = strrchr(file, '/');
    const char *bslash = strrchr(file, '\\');
    if (bslash && (!slash || bslash > slash)) slash = bslash;
    const char *name = slash ? slash + 1 : file;
    snprintf(buf, cap, "%s", name);
    char *dot = strrchr(buf, '.');
    if (dot) *dot = 0;
}

static void lock_queue(void) {
    while (__atomic_test_and_set(&g_lock, __ATOMIC_ACQUIRE)) {
    }
}

static void unlock_queue(void) {
    __atomic_clear(&g_lock, __ATOMIC_RELEASE);
}

static void post_batch(void);

static void push_event(const char *json) {
    lock_queue();
    if (g_queue_len >= XUNJI_QUEUE) {
        g_dropped++;
        unlock_queue();
        return;
    }
    snprintf(g_queue[g_queue_len], XUNJI_EVENT_MAX, "%s", json);
    g_queue_len++;
    long long now = now_ms();
    if (g_queue_len >= XUNJI_BATCH || now - g_last_flush_ms >= 200) {
        unlock_queue();
        post_batch();
        return;
    }
    unlock_queue();
}

static int open_socket(void) {
    xunji_socket fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd == XUNJI_INVALID) return -1;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((unsigned short)g_cfg.port);
    addr.sin_addr.s_addr = inet_addr(g_cfg.host);
    if (addr.sin_addr.s_addr == INADDR_NONE) {
        struct hostent *he = gethostbyname(g_cfg.host);
        if (!he) {
            xunji_close(fd);
            return -1;
        }
        memcpy(&addr.sin_addr, he->h_addr_list[0], (size_t)he->h_length);
    }
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        xunji_close(fd);
        return -1;
    }
    return (int)fd;
}

static void post_batch(void) {
    lock_queue();
    if (g_queue_len == 0) {
        unlock_queue();
        return;
    }
    int n = g_queue_len;
    g_queue_len = 0;
    g_last_flush_ms = now_ms();
    char local[XUNJI_QUEUE][XUNJI_EVENT_MAX];
    memcpy(local, g_queue, (size_t)n * XUNJI_EVENT_MAX);
    unlock_queue();

    size_t cap = (size_t)n * XUNJI_EVENT_MAX + 16;
    char *body = (char *)malloc(cap);
    if (!body) return;
    size_t off = 0;
    body[off++] = '[';
    for (int i = 0; i < n; i++) {
        if (i) body[off++] = ',';
        size_t len = strlen(local[i]);
        if (off + len + 2 >= cap) break;
        memcpy(body + off, local[i], len);
        off += len;
    }
    body[off++] = ']';
    body[off] = 0;

    int fd = open_socket();
    if (fd >= 0) {
        char header[512];
        int hlen = snprintf(header, sizeof(header),
                            "POST /v1/events HTTP/1.1\r\nHost: %s:%d\r\nContent-Type: application/json\r\n"
                            "Content-Length: %zu\r\nConnection: close\r\n\r\n",
                            g_cfg.host, g_cfg.port, strlen(body));
        send(fd, header, hlen, 0);
        send(fd, body, (int)strlen(body), 0);
        xunji_close(fd);
    }
    free(body);
}

static void envelope(char *out, size_t cap, const char *type, const char *trace, const char *span,
                     const char *symbol, const char *err, long long dur_us) {
    char extra[400];
    size_t eo = 0;
    extra[0] = 0;
    if (symbol) {
        eo += (size_t)snprintf(extra + eo, sizeof(extra) - eo, ",\"symbol\":\"%s\"", symbol);
    }
    if (err) {
        eo += (size_t)snprintf(extra + eo, sizeof(extra) - eo, ",\"err\":\"%s\"", err);
    }
    if (dur_us > 0) {
        snprintf(extra + eo, sizeof(extra) - eo, ",\"durUs\":%lld", dur_us);
    }
    long long seq = ++g_seq;
    snprintf(out, cap,
             "{\"v\":1,\"probe\":{\"id\":\"%s\",\"lang\":\"c\",\"kind\":\"agent\",\"name\":\"%s\",\"pid\":%d},"
             "\"traceId\":\"%s\",\"spanId\":\"%s\",\"type\":\"%s\",\"ts\":%lld,\"mono\":%lld,\"seq\":%lld,"
             "\"thread\":\"tid-0\"%s}",
             g_cfg.probe_id, g_cfg.probe_name, (int)xunji_getpid(), trace, span, type, now_ms(), mono_us(), seq, extra);
}

void xunji_probe_init(void) {
    if (g_inited) return;
    g_inited = 1;
#ifdef _WIN32
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
#endif
    memset(&g_cfg, 0, sizeof(g_cfg));
    /* traceId 必须跨进程唯一：固定种子会让两次运行的轨迹混在一起 */
    g_rng ^= (unsigned long long)now_ms()
           ^ ((unsigned long long)xunji_getpid() << 32)
           ^ (unsigned long long)(size_t)&g_cfg;
    for (int i = 0; i < 4; i++) next_rand();
    g_cfg.enabled = env_flag("XUNJI_NATIVE_ENABLE", 1);
    g_cfg.entry_only = env_flag("XUNJI_NATIVE_ENTRY_ONLY", 1);
    parse_daemon(env_or("XUNJI_DAEMON", "http://127.0.0.1:9527"));
    snprintf(g_cfg.probe_id, sizeof(g_cfg.probe_id), "%s", env_or("XUNJI_NATIVE_PROBE_ID", "c-0"));
    snprintf(g_cfg.probe_name, sizeof(g_cfg.probe_name), "%s", env_or("XUNJI_NATIVE_NAME", "native"));
    snprintf(g_cfg.entries, sizeof(g_cfg.entries), "%s", env_or("XUNJI_NATIVE_ENTRY", ""));
    g_start_ms = now_ms();
    g_last_flush_ms = g_start_ms;
    atexit(xunji_probe_shutdown);
    if (g_cfg.enabled) {
        char hello[XUNJI_EVENT_MAX];
        envelope(hello, sizeof(hello), "probe.hello", "-", "-", NULL, NULL, 0);
        push_event(hello);
    }
}

void xunji_probe_shutdown(void) {
    if (!g_cfg.enabled || g_stopped) return;
    g_stopped = 1;
    char bye[XUNJI_EVENT_MAX];
    envelope(bye, sizeof(bye), "probe.bye", "-", "-", NULL, NULL, 0);
    push_event(bye);
    post_batch();
}

static int is_entry(const char *symbol) {
    if (!g_cfg.entries[0]) return 1;
    return strstr(symbol, g_cfg.entries) != NULL;
}

int xunji_enter(xunji_frame *f, const char *file, const char *fn) {
    if (!f) return 0;
    f->active = 0;
    f->prev = NULL;
    f->start_us = (unsigned long long)mono_us();
    if (!g_inited) xunji_probe_init();
    if (!g_cfg.enabled) return 0;

    char base[128];
    base_no_ext(file, base, sizeof(base));
    char symbol[XUNJI_MAX_SYMBOL];
    snprintf(symbol, sizeof(symbol), "%s#%s", base, fn);

    xunji_ctx *cur = &g_ctx;
    char trace[32], span[32];
    if (cur->depth > 0) {
        if (g_cfg.entry_only && g_cfg.entries[0] && is_entry(symbol)) {
            make_id(trace, sizeof(trace), 'c');
            make_id(span, sizeof(span), 's');
        } else {
            snprintf(trace, sizeof(trace), "%s", cur->trace_id);
            make_id(span, sizeof(span), 's');
        }
    } else {
        if (g_cfg.entry_only && g_cfg.entries[0] && !is_entry(symbol)) return 0;
        make_id(trace, sizeof(trace), 'c');
        make_id(span, sizeof(span), 's');
    }

    snprintf(cur->trace_id, sizeof(cur->trace_id), "%s", trace);
    snprintf(cur->span_id, sizeof(cur->span_id), "%s", span);
    cur->depth++;

    char ev[XUNJI_EVENT_MAX];
    envelope(ev, sizeof(ev), "call.enter", trace, span, symbol, NULL, 0);
    push_event(ev);

    f->file = file;
    f->fn = fn;
    f->active = 1;
    return 1;
}

void xunji_leave(xunji_frame *f, const char *err) {
    if (!f || !f->active) return;
    f->active = 0;
    xunji_ctx *cur = &g_ctx;
    if (cur->depth > 0) cur->depth--;

    char base[128];
    base_no_ext(f->file, base, sizeof(base));
    char symbol[XUNJI_MAX_SYMBOL];
    snprintf(symbol, sizeof(symbol), "%s#%s", base, f->fn);

    long long dur = mono_us() - (long long)f->start_us;
    char ev[XUNJI_EVENT_MAX];
    envelope(ev, sizeof(ev), "call.exit", cur->trace_id, cur->span_id, symbol, err, dur);
    push_event(ev);
}

void xunji_span_begin(const char *name) {
    if (!g_inited) xunji_probe_init();
    if (!g_cfg.enabled) return;
    char ev[XUNJI_EVENT_MAX];
    envelope(ev, sizeof(ev), "call.enter", g_ctx.trace_id, g_ctx.span_id, name, NULL, 0);
    push_event(ev);
}

void xunji_span_end(const char *name) {
    if (!g_cfg.enabled) return;
    char ev[XUNJI_EVENT_MAX];
    envelope(ev, sizeof(ev), "call.exit", g_ctx.trace_id, g_ctx.span_id, name, NULL, 0);
    push_event(ev);
}
