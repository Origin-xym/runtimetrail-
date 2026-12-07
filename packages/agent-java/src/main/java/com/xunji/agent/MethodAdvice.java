package com.xunji.agent;

import net.bytebuddy.asm.Advice;

import java.lang.reflect.Method;

/**
 * 方法进出埋点。被 ByteBuddy 内联进目标方法体，
 * 因此所有被调用的辅助方法必须是 public static（跨 ClassLoader）。
 */
public class MethodAdvice {

    @Advice.OnMethodEnter
    public static long enter(@Advice.Origin Method method, @Advice.AllArguments Object[] args) {
        try {
            if (!TraceContext.active()) {
                return 0L;
            }
            String symbol = Symbols.resolve(method);
            Args.Result result = Args.describe(method, args);
            return TraceContext.enter(symbol, result.values, result.truncated);
        } catch (Throwable t) {
            Log.errorOnce("method enter", t);
            return 0L;
        }
    }

    @Advice.OnMethodExit(onThrowable = Throwable.class)
    public static void exit(@Advice.Enter long startNano,
                            @Advice.Origin Method method,
                            @Advice.Thrown Throwable thrown) {
        try {
            if (startNano == 0L) {
                return;
            }
            TraceContext.exit(Symbols.resolve(method), startNano, thrown);
        } catch (Throwable t) {
            Log.errorOnce("method exit", t);
        }
    }
}
