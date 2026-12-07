package com.xunji.agent;

import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/** 极简日志：只打启动、安装失败和限流错误，不逐事件输出。 */
public final class Log {

    private static final PrintStream OUT;
    private static final Set<String> ONCE = ConcurrentHashMap.newKeySet();

    static {
        PrintStream p;
        try {
            p = new PrintStream(new FileOutputStream(FileDescriptor.err), true, StandardCharsets.UTF_8);
        } catch (Throwable t) {
            p = System.err;
        }
        OUT = p;
    }

    private Log() {
    }

    public static void info(String msg) {
        OUT.println("[xunji] " + msg);
    }

    public static void errorOnce(String key, Throwable t) {
        if (!ONCE.add(key)) {
            return;
        }
        OUT.println("[xunji] " + key + " : " + t.getClass().getName()
                + (t.getMessage() == null ? "" : ": " + t.getMessage()));
    }

    public static void error(String msg, Throwable t) {
        OUT.println("[xunji] " + msg + " : " + t.getClass().getName()
                + (t.getMessage() == null ? "" : ": " + t.getMessage()));
    }
}
