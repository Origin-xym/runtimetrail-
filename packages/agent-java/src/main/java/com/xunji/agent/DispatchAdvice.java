package com.xunji.agent;

import net.bytebuddy.asm.Advice;

import java.lang.reflect.Method;

/**
 * DispatcherServlet.doDispatch 入口：从请求头取 traceId / 父 span。
 * 用反射读 HttpServletRequest，避免 Agent 依赖具体 Servlet 版本。
 */
public class DispatchAdvice {

    private static final String TRACE_HEADER = "X-Xunji-Trace-Id";
    private static final String SPAN_HEADER = "X-Xunji-Span-Id";

    @Advice.OnMethodEnter
    public static void enter(@Advice.Argument(0) Object request) {
        try {
            if (request == null) {
                return;
            }
            String traceId = str(call(request, "getHeader", new Class<?>[]{String.class}, TRACE_HEADER));
            if (traceId == null || traceId.isBlank()) {
                return;
            }
            String parent = str(call(request, "getHeader", new Class<?>[]{String.class}, SPAN_HEADER));
            String method = str(call(request, "getMethod"));
            String path = str(call(request, "getRequestURI"));
            String query = str(call(request, "getQueryString"));
            String span = Ids.span();
            TraceContext.begin(traceId, span, parent);
            Reporter.entry(traceId, span, parent, method, path, query,
                    Thread.currentThread().getName());
        } catch (Throwable t) {
            Log.errorOnce("dispatch enter", t);
        }
    }

    @Advice.OnMethodExit(onThrowable = Throwable.class)
    public static void exit() {
        TraceContext.clear();
    }

    /**
     * 必须是 public static：Advice 内联进 DispatcherServlet 后，
     * private 方法跨 ClassLoader 会抛 IllegalAccessError。
     */
    public static Object call(Object target, String name, Class<?>[] types, Object... args) {
        if (target == null) {
            return null;
        }
        Method method = find(target.getClass(), name, types);
        if (method == null) {
            return null;
        }
        try {
            try {
                method.setAccessible(true);
            } catch (Throwable ignored) {
                // 公共方法不需要 setAccessible
            }
            return method.invoke(target, args);
        } catch (Throwable t) {
            return null;
        }
    }

    public static Object call(Object target, String name) {
        return call(target, name, new Class<?>[0]);
    }

    public static String str(Object o) {
        return o == null ? null : String.valueOf(o);
    }

    public static Method find(Class<?> type, String name, Class<?>[] types) {
        Class<?> current = type;
        while (current != null && current != Object.class) {
            try {
                return current.getMethod(name, types);
            } catch (NoSuchMethodException ignored) {
                // 继续找接口 / 父类
            }
            for (Class<?> itf : current.getInterfaces()) {
                try {
                    return itf.getMethod(name, types);
                } catch (NoSuchMethodException ignored) {
                    // 继续
                }
            }
            current = current.getSuperclass();
        }
        return null;
    }
}
