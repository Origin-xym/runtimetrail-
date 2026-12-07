package com.xunji.agent;

/**
 * 每线程 spanId 栈。进入 push，退出 pop；跨线程用 wrap 显式携带
 * (traceId, parentSpanId)，没有 trace 的后台线程不采集。
 */
public final class TraceContext {

    private static final ThreadLocal<State> STATE = new ThreadLocal<>();

    private TraceContext() {
    }

    private static final class State {
        final String traceId;
        final java.util.ArrayDeque<String> stack = new java.util.ArrayDeque<>();

        State(String traceId) {
            this.traceId = traceId;
        }
    }

    public static final class Snapshot {
        public final String traceId;
        public final String spanId;

        Snapshot(String traceId, String spanId) {
            this.traceId = traceId;
            this.spanId = spanId;
        }
    }

    /** HTTP 入口：entry span 作为当前线程栈底。 */
    public static void begin(String traceId, String entrySpan, String parentSpan) {
        State s = new State(traceId);
        s.stack.push(entrySpan);
        STATE.set(s);
    }

    public static void clear() {
        STATE.remove();
    }

    public static boolean active() {
        State s = STATE.get();
        return s != null && s.traceId != null && !s.stack.isEmpty();
    }

    public static String currentTraceId() {
        State s = STATE.get();
        return s == null ? null : s.traceId;
    }

    public static String currentSpan() {
        State s = STATE.get();
        return s == null || s.stack.isEmpty() ? null : s.stack.peek();
    }

    /**
     * 方法进入。返回 0 表示当前线程没有 trace，不应采集。
     * 必须先 push 再上报，保证即使上报失败，退出时栈仍然成对。
     */
    public static long enter(String symbol, String[] args, boolean argsTruncated) {
        State s = STATE.get();
        if (s == null || s.traceId == null || s.stack.isEmpty()) {
            return 0L;
        }
        String span = Ids.span();
        String parent = s.stack.peek();
        s.stack.push(span);
        try {
            Reporter.callEnter(s.traceId, span, parent, symbol, args, argsTruncated);
        } catch (Throwable t) {
            Log.errorOnce("call.enter report", t);
        }
        return System.nanoTime();
    }

    public static void exit(String symbol, long startNano, Throwable thrown) {
        if (startNano == 0L) {
            return;
        }
        State s = STATE.get();
        if (s == null || s.stack.isEmpty()) {
            return;
        }
        String span = s.stack.pop();
        long durUs = Math.max(0L, (System.nanoTime() - startNano) / 1000L);
        try {
            Reporter.callExit(s.traceId, span, symbol, durUs, thrown);
        } catch (Throwable t) {
            Log.errorOnce("call.exit report", t);
        }
    }

    public static Snapshot capture() {
        State s = STATE.get();
        if (s == null || s.traceId == null || s.stack.isEmpty()) {
            return null;
        }
        return new Snapshot(s.traceId, s.stack.peek());
    }

    /** 包装 Runnable：提交时捕获，执行时恢复；执行完恢复线程原来的状态。 */
    public static Runnable wrap(Runnable task) {
        if (task == null) {
            return null;
        }
        Snapshot snap = capture();
        if (snap == null) {
            return task;
        }
        return () -> {
            State previous = STATE.get();
            State s = new State(snap.traceId);
            s.stack.push(snap.spanId);
            STATE.set(s);
            try {
                task.run();
            } finally {
                if (previous == null) {
                    STATE.remove();
                } else {
                    STATE.set(previous);
                }
            }
        };
    }

    public static <T> java.util.concurrent.Callable<T> wrap(java.util.concurrent.Callable<T> task) {
        if (task == null) {
            return null;
        }
        Snapshot snap = capture();
        if (snap == null) {
            return task;
        }
        return () -> {
            State previous = STATE.get();
            State s = new State(snap.traceId);
            s.stack.push(snap.spanId);
            STATE.set(s);
            try {
                return task.call();
            } finally {
                if (previous == null) {
                    STATE.remove();
                } else {
                    STATE.set(previous);
                }
            }
        };
    }

    /**
     * 包装 Executor：提交任务时捕获当前 trace，执行时恢复。
     * 适用于 CompletableFuture.runAsync(task, TraceContext.executor(pool)) 这类显式传 executor 的场景。
     */
    public static java.util.concurrent.Executor executor(java.util.concurrent.Executor delegate) {
        if (delegate == null) {
            return null;
        }
        return task -> delegate.execute(wrap(task));
    }
}
