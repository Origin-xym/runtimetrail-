package com.xunji.agent;

import net.bytebuddy.asm.Advice;

/** ThreadPoolTaskExecutor.execute / submit(Runnable) 的参数包装。 */
public class RunnableTaskAdvice {

    @Advice.OnMethodEnter
    public static void enter(@Advice.Argument(value = 0, readOnly = false) Runnable task) {
        if (task != null) {
            task = TraceContext.wrap(task);
        }
    }
}
