package com.xunji.agent;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Collection;
import java.util.List;
import java.util.Map;

/**
 * MyBatis 反射读取 BoundSql：不编译依赖 MyBatis，避免版本绑定。
 * 入口是 DefaultSqlSession 的 select/insert/update/delete 方法。
 */
public final class MyBatisSupport {

    private MyBatisSupport() {
    }

    public static final class SqlInfo {
        public final String mapperSymbol;
        public final String sql;
        public final String paramsJson;

        SqlInfo(String mapperSymbol, String sql, String paramsJson) {
            this.mapperSymbol = mapperSymbol;
            this.sql = sql;
            this.paramsJson = paramsJson;
        }
    }

    public static SqlInfo inspect(Object session, String statementId, Object parameter,
                                  boolean withParams) {
        if (session == null || statementId == null || statementId.isBlank()) {
            return null;
        }
        try {
            Object configuration = invoke(session, "getConfiguration");
            if (configuration == null) {
                return null;
            }
            Object mappedStatement = invoke(configuration, "getMappedStatement",
                    new Class<?>[]{String.class}, statementId);
            if (mappedStatement == null) {
                return null;
            }
            Object boundSql = invoke(mappedStatement, "getBoundSql",
                    new Class<?>[]{Object.class}, parameter);
            if (boundSql == null) {
                return null;
            }
            String sql = string(invoke(boundSql, "getSql"));
            if (sql == null || sql.isBlank()) {
                return null;
            }
            sql = Json.truncate(sql.trim(), 4000);
            String params = withParams ? extractParams(boundSql) : null;
            return new SqlInfo(mapperSymbol(statementId), sql, params);
        } catch (Throwable t) {
            Log.errorOnce("mybatis inspect", t);
            return null;
        }
    }

    public static int rowCount(Object result) {
        if (result == null) {
            return 0;
        }
        if (result instanceof Collection<?> c) {
            return c.size();
        }
        if (result instanceof Map<?, ?> m) {
            return m.size();
        }
        if (result.getClass().isArray()) {
            return java.lang.reflect.Array.getLength(result);
        }
        if (result instanceof Number n) {
            return n.intValue();
        }
        return -1;
    }

    private static String extractParams(Object boundSql) throws Exception {
        Object parameterObject = invoke(boundSql, "getParameterObject");
        Object mappingsObject = invoke(boundSql, "getParameterMappings");
        if (!(mappingsObject instanceof List<?> mappings)) {
            return "[]";
        }
        StringBuilder json = new StringBuilder("[");
        int count = 0;
        for (Object mapping : mappings) {
            if (count >= 32) {
                if (count > 0) {
                    json.append(',');
                }
                json.append(Json.quote("…"));
                break;
            }
            String property = string(invoke(mapping, "getProperty"));
            Object value;
            if (Sensitive.is(property)) {
                value = "<redacted>";
            } else {
                value = extract(parameterObject, property, boundSql);
            }
            if (count > 0) {
                json.append(',');
            }
            json.append(Json.value(value));
            count++;
        }
        return json.append(']').toString();
    }

    private static Object extract(Object target, String property, Object boundSql) {
        if (target == null) {
            return null;
        }
        if (property == null || property.isEmpty() || "_parameter".equals(property)) {
            return target;
        }
        if (property.startsWith("__frch_")) {
            // MyBatis <foreach> 把每个元素挂在 BoundSql.additionalParameters 上，
            // property 形如 __frch_item_0.name，真实值在 additionalParameter 里。
            int dot = property.indexOf('.');
            String key = dot > 0 ? property.substring(0, dot) : property;
            if (hasAdditionalParameter(boundSql, key)) {
                Object base = additionalParameter(boundSql, key);
                if (dot < 0) {
                    return base;
                }
                return extract(base, property.substring(dot + 1), boundSql);
            }
            return "<foreach>";
        }
        int dot = property.indexOf('.');
        if (dot > 0) {
            Object head = extract(target, property.substring(0, dot), boundSql);
            return extract(head, property.substring(dot + 1), boundSql);
        }
        if (target instanceof Map<?, ?> map) {
            if (map.containsKey(property)) {
                return map.get(property);
            }
            if (map.size() == 1) {
                return map.values().iterator().next();
            }
            return null;
        }
        if (target instanceof List<?> list) {
            try {
                int index = Integer.parseInt(property);
                return index >= 0 && index < list.size() ? list.get(index) : null;
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        if (target.getClass().isArray()) {
            try {
                int index = Integer.parseInt(property);
                return index >= 0 && index < java.lang.reflect.Array.getLength(target)
                        ? java.lang.reflect.Array.get(target, index) : null;
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        if (isSimple(target)) {
            return target;
        }

        String suffix = Character.toUpperCase(property.charAt(0)) + property.substring(1);
        Object value = invokeQuiet(target, "get" + suffix);
        if (value != null) {
            return value;
        }
        value = invokeQuiet(target, "is" + suffix);
        if (value != null) {
            return value;
        }
        value = invokeQuiet(target, property);
        if (value != null) {
            return value;
        }
        try {
            Field field = target.getClass().getDeclaredField(property);
            field.setAccessible(true);
            return field.get(target);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static boolean hasAdditionalParameter(Object boundSql, String name) {
        if (boundSql == null || name == null || name.isEmpty()) {
            return false;
        }
        try {
            Object value = invoke(boundSql, "hasAdditionalParameter",
                    new Class<?>[]{String.class}, name);
            return value instanceof Boolean && (Boolean) value;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static Object additionalParameter(Object boundSql, String name) {
        if (boundSql == null || name == null || name.isEmpty()) {
            return null;
        }
        try {
            return invoke(boundSql, "getAdditionalParameter",
                    new Class<?>[]{String.class}, name);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static boolean isSimple(Object value) {
        return value instanceof String
                || value instanceof Number
                || value instanceof Boolean
                || value instanceof Character
                || value instanceof Enum<?>
                || value instanceof java.util.Date
                || value instanceof java.time.temporal.Temporal
                || value instanceof java.util.UUID;
    }

    private static Object invokeQuiet(Object target, String name) {
        try {
            Method method = target.getClass().getMethod(name);
            method.setAccessible(true);
            return method.invoke(target);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static Object invoke(Object target, String name, Class<?>[] types, Object... args) throws Exception {
        Method method = find(target.getClass(), name, types);
        if (method == null) {
            return null;
        }
        method.setAccessible(true);
        return method.invoke(target, args);
    }

    private static Object invoke(Object target, String name) throws Exception {
        return invoke(target, name, new Class<?>[0]);
    }

    private static Method find(Class<?> type, String name, Class<?>[] types) {
        Class<?> current = type;
        while (current != null && current != Object.class) {
            try {
                return current.getMethod(name, types);
            } catch (NoSuchMethodException ignored) {
                // 继续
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

    private static String mapperSymbol(String statementId) {
        String id = statementId;
        int bang = id.indexOf('!');
        if (bang > 0) {
            id = id.substring(0, bang);
        }
        int dot = id.lastIndexOf('.');
        return dot > 0 ? id.substring(0, dot) + "#" + id.substring(dot + 1) : id;
    }

    private static String string(Object o) {
        return o == null ? null : String.valueOf(o);
    }
}
