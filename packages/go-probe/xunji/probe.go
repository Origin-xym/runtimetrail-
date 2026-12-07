// Package xunji 是循迹的 Go 运行时探针。
//
// 用法一：手动埋点
//
//	ctx, end := xunji.Enter(ctx, "order#Create")
//	defer end(nil)
//
// 用法二：用 xunji-instrument 自动插桩（只处理带 context.Context 参数的函数）
//
// 符号格式与其它探针一致：pkg#Func / pkg.Type#Method。
package xunji

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type ctxKey struct{}

type spanCtx struct {
	traceID string
	spanID  string
	events  int64
}

var (
	enabled   bool
	daemonURL string
	probeID   string
	probeName string
	entryOnly bool
	entries   map[string]bool
	maxEvents int64

	seq      int64
	startNs  = time.Now()
	queue    = make(chan Event, 4096)
	once     sync.Once
	client   = &http.Client{Timeout: 800 * time.Millisecond}
	dropped  int64
	exitOnce sync.Once
)

// Event 是上报给守护进程的最小事件信封。
type Event struct {
	V            int    `json:"v"`
	Probe        Probe  `json:"probe"`
	TraceID      string `json:"traceId"`
	SpanID       string `json:"spanId"`
	ParentSpanID string `json:"parentSpanId,omitempty"`
	Type         string `json:"type"`
	Ts           int64  `json:"ts"`
	Mono         int64  `json:"mono"`
	Seq          int64  `json:"seq"`
	Symbol       string   `json:"symbol,omitempty"`
	Thread       string   `json:"thread,omitempty"`
	Args         []string `json:"args,omitempty"`
	DurUs        int64    `json:"durUs,omitempty"`
	Err          string `json:"err,omitempty"`
	Method       string `json:"method,omitempty"`
	Path         string `json:"path,omitempty"`
	Query        string `json:"query,omitempty"`
}

// Probe 标识上报方。
type Probe struct {
	ID   string `json:"id"`
	Lang string `json:"lang"`
	Kind string `json:"kind"`
	Name string `json:"name,omitempty"`
	Pid  int    `json:"pid,omitempty"`
}

func init() {
	enabled = envBool("XUNJI_GO_ENABLE", true)
	daemonURL = strings.TrimRight(env("XUNJI_DAEMON", "http://127.0.0.1:9527"), "/")
	probeID = env("XUNJI_GO_PROBE_ID", "go-"+strconv.Itoa(os.Getpid()))
	probeName = env("XUNJI_GO_NAME", "go")
	entryOnly = envBool("XUNJI_GO_ENTRY_ONLY", true)
	entries = map[string]bool{}
	for _, e := range strings.Split(env("XUNJI_GO_ENTRY", ""), ",") {
		e = strings.TrimSpace(e)
		if e != "" {
			entries[e] = true
		}
	}
	maxEvents = 6000
	if raw := env("XUNJI_GO_MAX_EVENTS", ""); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n > 0 {
			maxEvents = n
		}
	}
	if enabled {
		startReporter()
		hello()
	}
}

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func envBool(name string, fallback bool) bool {
	raw := os.Getenv(name)
	if raw == "" {
		return fallback
	}
	switch strings.ToLower(raw) {
	case "0", "false", "no", "off":
		return false
	}
	return true
}

func newID(prefix string) string {
	buf := make([]byte, 6)
	_, _ = rand.Read(buf)
	return prefix + hex.EncodeToString(buf)
}

func isEntry(name string) bool {
	if len(entries) == 0 {
		return true
	}
	if entries[name] {
		return true
	}
	for e := range entries {
		if strings.HasSuffix(name, "#"+e) || strings.Contains(name, e) {
			return true
		}
	}
	return false
}

func fromCtx(ctx context.Context) *spanCtx {
	if ctx == nil {
		return nil
	}
	if s, ok := ctx.Value(ctxKey{}).(*spanCtx); ok {
		return s
	}
	return nil
}

// Enter 进入一个函数。返回的 end 必须 defer 调用。
func Enter(ctx context.Context, name string) (context.Context, func(error)) {
	if !enabled || name == "" {
		return ctx, func(error) {}
	}
	if ctx == nil {
		ctx = context.Background()
	}

	parent := fromCtx(ctx)
	var cur *spanCtx
	if parent != nil {
		if entryOnly && len(entries) > 0 && isEntry(name) {
			cur = &spanCtx{traceID: newID("g"), spanID: newID("s")}
		} else {
			cur = &spanCtx{traceID: parent.traceID, spanID: newID("s")}
		}
	} else {
		if entryOnly && len(entries) > 0 && !isEntry(name) {
			return ctx, func(error) {}
		}
		cur = &spanCtx{traceID: newID("g"), spanID: newID("s")}
	}

	parentSpan := ""
	if parent != nil && cur.traceID == parent.traceID {
		parentSpan = parent.spanID
	}

	start := time.Now()
	emit(Event{
		Type:         "call.enter",
		TraceID:      cur.traceID,
		SpanID:       cur.spanID,
		ParentSpanID: parentSpan,
		Symbol:       name,
	})
	atomic.AddInt64(&cur.events, 1)

	var done int32
	return context.WithValue(ctx, ctxKey{}, cur), func(err error) {
		if atomic.CompareAndSwapInt32(&done, 0, 1) {
			ev := Event{
				Type:    "call.exit",
				TraceID: cur.traceID,
				SpanID:  cur.spanID,
				Symbol:  name,
				DurUs:   time.Since(start).Microseconds(),
			}
			if err != nil {
				ev.Err = err.Error()
			}
			emit(ev)
		}
	}
}

// Span 是 Enter 的简化包装，适合没有 context 的场景。
func Span(name string, fn func()) {
	ctx, end := Enter(context.Background(), name)
	_ = ctx
	defer end(nil)
	fn()
}

// Middleware 接住上游传来的 X-Xunji-* 头，进而在下游继续传播。
func Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !enabled {
			next.ServeHTTP(w, r)
			return
		}
		traceID := r.Header.Get("X-Xunji-Trace-Id")
		if traceID == "" {
			next.ServeHTTP(w, r)
			return
		}
		parent := r.Header.Get("X-Xunji-Span-Id")
		cur := &spanCtx{traceID: traceID, spanID: newID("s")}
		ctx := context.WithValue(r.Context(), ctxKey{}, cur)
		path, query := r.URL.Path, r.URL.RawQuery
		ev := Event{
			Type:    "entry",
			TraceID: cur.traceID,
			SpanID:  cur.spanID,
			Method:  r.Method,
			Path:    path,
			Query:   query,
		}
		if parent != "" {
			ev.ParentSpanID = parent
		}
		emit(ev)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

type traceTransport struct {
	base http.RoundTripper
}

func (t *traceTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if cur := fromCtx(req.Context()); cur != nil {
		clone := req.Clone(req.Context())
		clone.Header.Set("X-Xunji-Trace-Id", cur.traceID)
		clone.Header.Set("X-Xunji-Span-Id", cur.spanID)
		req = clone
	}
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(req)
}

// Client 给 http.Client 加 trace 头传播，返回新实例，不改原对象。
func Client(c *http.Client) *http.Client {
	out := &http.Client{Timeout: 30 * time.Second}
	if c != nil {
		cp := *c
		out = &cp
	}
	base := out.Transport
	if _, ok := base.(*traceTransport); !ok {
		out.Transport = &traceTransport{base: base}
	}
	return out
}

// CurrentContext 返回当前 trace/span，供业务日志使用。
func CurrentContext(ctx context.Context) (traceID, spanID string) {
	if cur := fromCtx(ctx); cur != nil {
		return cur.traceID, cur.spanID
	}
	return "", ""
}

func emit(ev Event) {
	if !enabled {
		return
	}
	ev.V = 1
	ev.Probe = Probe{ID: probeID, Lang: "go", Kind: "agent", Name: probeName, Pid: os.Getpid()}
	ev.Ts = time.Now().UnixMilli()
	ev.Mono = time.Since(startNs).Microseconds()
	ev.Seq = atomic.AddInt64(&seq, 1)
	if ev.Thread == "" {
		ev.Thread = "pid-" + strconv.Itoa(os.Getpid())
	}
	select {
	case queue <- ev:
	default:
		atomic.AddInt64(&dropped, 1)
	}
}

func lifecycle(typ string) {
	emit(Event{Type: typ, TraceID: "-", SpanID: "-"})
}

func startReporter() {
	once.Do(func() {
		go func() {
			batch := make([]Event, 0, 50)
			timer := time.NewTimer(200 * time.Millisecond)
			defer timer.Stop()
			for {
				select {
				case ev := <-queue:
					batch = append(batch, ev)
					if len(batch) >= 50 {
						send(batch)
						batch = batch[:0]
					}
				case <-timer.C:
					if len(batch) > 0 {
						send(batch)
						batch = batch[:0]
					}
					timer.Reset(200 * time.Millisecond)
				}
			}
		}()
	})
}

func send(batch []Event) {
	body, err := json.Marshal(batch)
	if err != nil {
		return
	}
	resp, err := client.Post(daemonURL+"/v1/events", "application/json", bytes.NewReader(body))
	if err != nil {
		return
	}
	resp.Body.Close()
}

func hello() {
	lifecycle("probe.hello")
}

// Exit 在进程退出前刷一次队列；main 里 defer 调用即可。
func Exit() {
	exitOnce.Do(func() {
		lifecycle("probe.bye")
		time.Sleep(250 * time.Millisecond)
	})
}

// ScopeRoots 只用于文档/自检时打印当前采集根目录。
func ScopeRoots() []string {
	out := []string{}
	for _, part := range filepath.SplitList(env("XUNJI_GO_ROOTS", "")) {
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}
