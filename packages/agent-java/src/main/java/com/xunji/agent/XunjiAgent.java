package com.xunji.agent;

import net.bytebuddy.agent.builder.AgentBuilder;
import net.bytebuddy.asm.Advice;
import net.bytebuddy.description.method.MethodDescription;
import net.bytebuddy.description.type.TypeDescription;
import net.bytebuddy.matcher.ElementMatcher;
import net.bytebuddy.utility.JavaModule;

import java.lang.instrument.Instrumentation;
import java.util.concurrent.Callable;
import java.util.concurrent.atomic.AtomicBoolean;

import static net.bytebuddy.matcher.ElementMatchers.*;

/**
 * 循迹 Java Agent。
 *
 * 启动示例（参数全部 ASCII）：
 *   -javaagent:D:/path/xunji-agent.jar=scope=com.example,daemon=http://127.0.0.1:9527,sqlParams=on
 *
 * 注意：scope 白名单是硬性前提。ALL 会插桩 Spring Boot 类加载器，
 * 单次请求可能产生上百万事件。
 */
public class XunjiAgent {

    private static final AtomicBoolean INSTALLED = new AtomicBoolean(false);

    public static void premain(String agentArgs, Instrumentation inst) {
        if (!INSTALLED.compareAndSet(false, true)) {
            Log.info("agent already installed; skip duplicate attach");
            return;
        }
        Config cfg = Config.parse(agentArgs);
        Reporter.init(cfg);
        Log.info("agent loaded version=" + cfg.agentVersion
                + " scope=" + cfg.scope
                + " daemon=" + cfg.daemon
                + " probe=" + cfg.probeId
                + " sqlParams=" + cfg.sqlParams
                + " trivial=" + cfg.trivial);
        Reporter.hello();

        try {
            Runtime.getRuntime().addShutdownHook(new Thread(Reporter::shutdown, "xunji-shutdown"));
        } catch (Throwable ignored) {
            // JVM 正在关闭时可能拒绝注册
        }

        try {
            install(cfg, inst);
            System.setProperty("xunji.agent", "true");
        } catch (Throwable t) {
            Log.error("install failed", t);
        }
    }

    /** 支持 attach 方式（暂未在 CLI 中使用，保留入口）。 */
    public static void agentmain(String agentArgs, Instrumentation inst) {
        premain(agentArgs, inst);
    }

    private static void install(Config cfg, Instrumentation inst) {
        if (cfg.scope == null || cfg.scope.isBlank()) {
            Log.info("scope is empty; method tracing disabled (set scope=<package>)");
        }
        ElementMatcher.Junction<MethodDescription> methodMatcher = buildMethodMatcher(cfg.trivial);

        // Spring MVC 控制器依赖 @RequestParam / @PathVariable 的隐式参数名。
        // disableClassFormatChanges() 的 retransform 会抹掉 MethodParameters，
        // 所以控制器类不做方法插桩；HTTP 入口仍由 DispatcherServlet 记录，
        // Service / Mapper / SQL 仍正常插桩。
        ElementMatcher.Junction<TypeDescription> springEndpoint =
                isAnnotatedWith(named("org.springframework.web.bind.annotation.RestController"))
                        .or(isAnnotatedWith(named("org.springframework.stereotype.Controller")))
                        .or(isAnnotatedWith(named("org.springframework.web.bind.annotation.ControllerAdvice")))
                        .or(isAnnotatedWith(named("org.springframework.web.bind.annotation.RestControllerAdvice")));
        ElementMatcher.Junction<TypeDescription> scopeMatcher = buildScopeMatcher(cfg.scope, springEndpoint);

        // disableClassFormatChanges() 是 retransform 中稳定内联 Advice 的前提；
        // 它会抹掉 MethodParameters，因此通过上面的 matcher 排除 Spring MVC 控制器。
        AgentBuilder builder = new AgentBuilder.Default()
                .disableClassFormatChanges()
                .with(AgentBuilder.RedefinitionStrategy.RETRANSFORMATION)
                .ignore(nameStartsWith("com.xunji.")
                        .or(nameStartsWith("net.bytebuddy."))
                        .or(nameStartsWith("org.springframework.boot.loader.")))
                .type(scopeMatcher)
                .transform((b, td, cl, module, pd) ->
                        b.visit(Advice.to(MethodAdvice.class).on(methodMatcher)))
                .type(named("org.springframework.web.servlet.DispatcherServlet"))
                .transform((b, td, cl, module, pd) ->
                        b.visit(Advice.to(DispatchAdvice.class).on(
                                named("doDispatch").and(takesArguments(2)))))
                .type(named("org.apache.ibatis.session.defaults.DefaultSqlSession"))
                .transform((b, td, cl, module, pd) ->
                        b.visit(Advice.to(DbAdvice.class).on(dbMethods())))
                .type(named("org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor"))
                .transform((b, td, cl, module, pd) -> b
                        .visit(Advice.to(RunnableTaskAdvice.class).on(
                                named("execute").and(takesArguments(1))
                                        .and(takesArgument(0, Runnable.class))))
                        .visit(Advice.to(RunnableTaskAdvice.class).on(
                                named("submit").and(takesArguments(1))
                                        .and(takesArgument(0, Runnable.class))))
                        .visit(Advice.to(RunnableTaskAdvice.class).on(
                                named("submit").and(takesArguments(2))
                                        .and(takesArgument(0, Runnable.class))))
                        .visit(Advice.to(CallableTaskAdvice.class).on(
                                named("submit").and(takesArguments(1))
                                        .and(takesArgument(0, Callable.class)))));

        builder.with(new AgentBuilder.Listener.Adapter() {
            @Override
            public void onError(String typeName, ClassLoader classLoader,
                                JavaModule module, boolean loaded, Throwable throwable) {
                Log.errorOnce("transform " + typeName, throwable);
            }
        }).installOn(inst);

        Log.info("bytebuddy installed");
    }

    private static ElementMatcher.Junction<MethodDescription> dbMethods() {
        return namedOneOf("selectList", "selectOne", "selectMap", "insert", "update", "delete")
                .and(not(isAbstract()))
                .and(takesArgument(0, String.class))
                .and(takesArguments(2).or(takesArguments(3)));
    }

    private static ElementMatcher.Junction<TypeDescription> buildScopeMatcher(
            String scope, ElementMatcher.Junction<TypeDescription> excluded) {
        if (scope == null || scope.isBlank()) {
            return none();
        }
        if ("ALL".equalsIgnoreCase(scope)) {
            return not(nameStartsWith("java.")
                    .or(nameStartsWith("javax."))
                    .or(nameStartsWith("jakarta."))
                    .or(nameStartsWith("jdk."))
                    .or(nameStartsWith("sun."))
                    .or(nameStartsWith("com.sun."))
                    .or(nameStartsWith("com.xunji."))
                    .or(nameStartsWith("net.bytebuddy."))
                    .or(nameStartsWith("org.springframework.boot.loader."))
                    .or(nameStartsWith("org.apache.catalina."))
                    .or(nameStartsWith("org.apache.tomcat.")))
                    .and(not(excluded));
        }

        ElementMatcher.Junction<TypeDescription> proxyPkg =
                nameStartsWith("com.sun.proxy.").or(nameStartsWith("jdk.proxy"));

        ElementMatcher.Junction<TypeDescription> result = null;
        for (String raw : scope.split(";")) {
            String prefix = raw.trim();
            if (prefix.isEmpty()) {
                continue;
            }
            ElementMatcher.Junction<TypeDescription> one = nameStartsWith(prefix + ".")
                    .or(proxyPkg.and(hasSuperType(nameStartsWith(prefix + "."))));
            result = result == null ? one : result.or(one);
        }
        return result != null ? result.and(not(excluded)) : none();
    }

    private static ElementMatcher.Junction<MethodDescription> buildMethodMatcher(boolean trivial) {
        ElementMatcher.Junction<MethodDescription> matcher = isMethod()
                .and(not(isAbstract()))
                .and(not(isNative()))
                .and(not(isSynthetic()))
                .and(not(isConstructor()))
                .and(not(isTypeInitializer()));
        if (!trivial) {
            matcher = matcher
                    .and(not(nameMatches("get[A-Z].*").and(takesArguments(0))))
                    .and(not(nameMatches("set[A-Z].*").and(takesArguments(1))))
                    .and(not(nameMatches("is[A-Z].*").and(takesArguments(0))))
                    .and(not(namedOneOf("equals", "hashCode", "toString",
                            "canEqual", "builder", "build")));
        }
        return matcher;
    }
}
