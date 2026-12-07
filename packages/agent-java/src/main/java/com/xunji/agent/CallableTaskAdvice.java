package com.xunji.agent;

import net.bytebuddy.asm.Advice;

import java.util.concurrent.Callable;

/** ThreadPoolTaskExecutor.submit(Callable) 的参数包装。 */
public class CallableTaskAdvice {

    @Advice.OnMethodEnter
    public static void enter(@Advice.Argument(value = 0, readOnly = false) Callable<?> task) {
        if (task != null) {
            task = TraceContext.wrap(task);
        }
    }
}
