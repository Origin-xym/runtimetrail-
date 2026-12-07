package com.xunji.agent;

import java.lang.reflect.Method;
import java.lang.reflect.Parameter;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 参数描述：基础类型转字符串，复杂对象只记 <类名>。
 * 参数名命中敏感词时直接输出 <redacted>，原始值不落任何字符串。
 */
public final class Args {

    private static final int MAX_ARGS = 32;
    private static final int MAX_LEN = 200;
    private static final Map<Method, String[]> NAMES = new ConcurrentHashMap<>();

    private Args() {
    }

    public static final class Result {
        public final String[] values;
        public final boolean truncated;

        Result(String[] values, boolean truncated) {
            this.values = values;
            this.truncated = truncated;
        }
    }

    public static Result describe(Method method, Object[] args) {
        if (args == null || args.length == 0) {
            return new Result(new String[0], false);
        }
        String[] names = NAMES.computeIfAbsent(method, Args::parameterNames);
        int n = Math.min(args.length, MAX_ARGS);
        String[] values = new String[n];
        boolean truncated = args.length > MAX_ARGS;
        for (int i = 0; i < n; i++) {
            if (Sensitive.is(names[i])) {
                values[i] = "<redacted>";
                continue;
            }
            String s = value(args[i]);
            if (s.length() > MAX_LEN) {
                values[i] = s.substring(0, MAX_LEN) + "…";
                truncated = true;
            } else {
                values[i] = s;
            }
        }
        return new Result(values, truncated);
    }

    private static String value(Object o) {
        if (o == null) {
            return "null";
        }
        if (o instanceof String s) {
            return s;
        }
        if (o instanceof Number || o instanceof Boolean || o instanceof Character || o instanceof Enum<?>) {
            return String.valueOf(o);
        }
        if (o.getClass().isArray()) {
            return "<" + o.getClass().getSimpleName() + ">";
        }
        return "<" + o.getClass().getSimpleName() + ">";
    }

    private static String[] parameterNames(Method method) {
        Method source = originalMethod(method);
        Parameter[] parameters;
        try {
            parameters = source.getParameters();
        } catch (Throwable t) {
            parameters = new Parameter[0];
        }
        String[] names = new String[parameters.length];
        boolean allPlaceholder = true;
        for (int i = 0; i < parameters.length; i++) {
            String name = parameters[i].getName();
            names[i] = (name == null || name.isBlank()) ? "arg" + i : name;
            if (!names[i].equals("arg" + i)) {
                allPlaceholder = false;
            }
        }
        // CGLIB 生成的代理方法通常没有 MethodParameters，回退到父类/接口上的原方法。
        if (allPlaceholder && source != method) {
            return parameterNames(source);
        }
        return names;
    }

    private static Method originalMethod(Method method) {
        Class<?> type = method.getDeclaringClass();
        Class<?> current = type.getSuperclass();
        while (current != null && current != Object.class) {
            try {
                Method candidate = current.getDeclaredMethod(method.getName(), method.getParameterTypes());
                candidate.setAccessible(true);
                return candidate;
            } catch (NoSuchMethodException ignored) {
                // 继续找父类
            }
            current = current.getSuperclass();
        }
        for (Class<?> itf : type.getInterfaces()) {
            try {
                return itf.getMethod(method.getName(), method.getParameterTypes());
            } catch (NoSuchMethodException ignored) {
                // 继续找下一个接口
            }
        }
        return method;
    }
}
