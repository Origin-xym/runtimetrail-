package com.xunji.agent;

import java.lang.reflect.Method;
import java.lang.reflect.Proxy;

/**
 * 符号归一：全限定类名#方法名。
 * JDK 动态代理（MyBatis Mapper）反查接口，避免 jdk.proxy3.$Proxy130 这种无意义符号。
 * CGLIB 后缀留给守护进程处理，Agent 只保证格式稳定。
 */
public final class Symbols {

    private Symbols() {
    }

    public static String resolve(Method method) {
        if (method == null) {
            return "unknown#unknown";
        }
        Class<?> type = method.getDeclaringClass();
        String name = method.getName();

        if (Proxy.isProxyClass(type)) {
            for (Class<?> itf : type.getInterfaces()) {
                try {
                    itf.getMethod(name, method.getParameterTypes());
                    return itf.getName() + "#" + name;
                } catch (NoSuchMethodException ignored) {
                    // 继续找下一个接口
                }
            }
        }
        return type.getName() + "#" + name;
    }
}
