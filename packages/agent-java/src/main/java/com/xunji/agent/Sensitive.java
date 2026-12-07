package com.xunji.agent;

import java.util.Locale;
import java.util.Set;

/**
 * 参数名脱敏。协议要求按参数名匹配，大小写不敏感。
 * 同时做 camelCase 拆分，userPassword / authToken 也能命中。
 */
public final class Sensitive {

    private static final Set<String> NAMES = Set.of(
            "password", "pwd", "pass", "secret", "token", "authorization", "cookie",
            "idcard", "phone", "mobile", "email", "bankcard", "cvv"
    );

    private Sensitive() {
    }

    public static boolean is(String name) {
        if (name == null || name.isEmpty()) {
            return false;
        }
        String normalized = name.replaceAll("[^A-Za-z0-9]", "").toLowerCase(Locale.ROOT);
        if (NAMES.contains(normalized)) {
            return true;
        }

        StringBuilder token = new StringBuilder();
        for (int i = 0; i < name.length(); i++) {
            char c = name.charAt(i);
            if (!Character.isLetterOrDigit(c)) {
                if (token.length() > 0 && NAMES.contains(token.toString().toLowerCase(Locale.ROOT))) {
                    return true;
                }
                token.setLength(0);
                continue;
            }
            if (Character.isUpperCase(c) && token.length() > 0
                    && !Character.isUpperCase(token.charAt(token.length() - 1))) {
                if (NAMES.contains(token.toString().toLowerCase(Locale.ROOT))) {
                    return true;
                }
                token.setLength(0);
            }
            token.append(c);
        }
        return token.length() > 0 && NAMES.contains(token.toString().toLowerCase(Locale.ROOT));
    }
}
