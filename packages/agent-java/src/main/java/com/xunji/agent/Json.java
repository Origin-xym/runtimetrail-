package com.xunji.agent;

/** 无第三方依赖的 JSON 片段工具。 */
public final class Json {

    private Json() {
    }

    public static String quote(String s) {
        if (s == null) {
            return "null";
        }
        StringBuilder sb = new StringBuilder(s.length() + 8);
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                }
            }
        }
        return sb.append('"').toString();
    }

    /** 只序列化基础类型；复杂对象只给类名，避免触发 toString 副作用。 */
    public static String value(Object o) {
        if (o == null) {
            return "null";
        }
        if (o instanceof String s) {
            return quote(truncate(s, 200));
        }
        if (o instanceof Number || o instanceof Boolean) {
            return String.valueOf(o);
        }
        if (o instanceof Character || o instanceof Enum<?>) {
            return quote(truncate(String.valueOf(o), 200));
        }
        if (o.getClass().isArray()) {
            return quote("<" + o.getClass().getSimpleName() + ">");
        }
        return quote("<" + o.getClass().getSimpleName() + ">");
    }

    public static String truncate(String s, int max) {
        if (s == null) {
            return "";
        }
        if (s.length() <= max) {
            return s;
        }
        return s.substring(0, max) + "…";
    }
}
