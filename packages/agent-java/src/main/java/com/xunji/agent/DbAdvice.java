package com.xunji.agent;

import net.bytebuddy.asm.Advice;

/**
 * 数据库访问埋点：DefaultSqlSession 的 select / insert / update / delete。
 * 只在已有 trace 时执行，避免后台任务产生噪音。
 */
public class DbAdvice {

    @Advice.OnMethodEnter
    public static long enter() {
        return TraceContext.active() ? System.nanoTime() : 0L;
    }

    @Advice.OnMethodExit(onThrowable = Throwable.class)
    public static void exit(@Advice.Enter long startNano,
                            @Advice.This Object session,
                            @Advice.Argument(0) String statement,
                            @Advice.Argument(1) Object parameter,
                            @Advice.Return Object result,
                            @Advice.Thrown Throwable thrown) {
        if (startNano == 0L || thrown != null) {
            return;
        }
        try {
            MyBatisSupport.SqlInfo info = MyBatisSupport.inspect(
                    session, statement, parameter, Reporter.sqlParams());
            if (info == null) {
                return;
            }
            long durUs = Math.max(0L, (System.nanoTime() - startNano) / 1000L);
            Reporter.db(info.mapperSymbol, info.sql, info.paramsJson,
                    MyBatisSupport.rowCount(result), durUs);
        } catch (Throwable t) {
            Log.errorOnce("db exit", t);
        }
    }
}
