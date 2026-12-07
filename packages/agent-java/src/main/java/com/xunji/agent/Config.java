package com.xunji.agent;

/**
 * Agent 参数：全部是 ASCII，避免 -javaagent 参数串被 JVM 按 GBK 解码损坏。
 *
 * 用法：
 *   -javaagent:xunji-agent.jar=scope=com.example,daemon=http://127.0.0.1:9527,sqlParams=on,trivial=false
 */
public final class Config {

    public final String scope;
    public final String daemon;
    public final boolean trivial;
    public final boolean sqlParams;
    public final String dbKind;
    public final String probeId;
    public final String agentVersion = "0.1.0";

    private Config(String scope, String daemon, boolean trivial, boolean sqlParams,
                   String dbKind, String probeId) {
        this.scope = scope;
        this.daemon = daemon;
        this.trivial = trivial;
        this.sqlParams = sqlParams;
        this.dbKind = dbKind;
        this.probeId = probeId;
    }

    public static Config parse(String args) {
        String scope = "";
        String daemon = "http://127.0.0.1:9527";
        boolean trivial = false;
        boolean sqlParams = true;
        String dbKind = "mysql";
        String probeId = null;

        if (args != null && !args.isBlank()) {
            for (String part : args.split(",")) {
                int i = part.indexOf('=');
                if (i <= 0) {
                    continue;
                }
                String key = part.substring(0, i).trim();
                String value = part.substring(i + 1).trim();
                switch (key) {
                    case "scope" -> scope = value;
                    case "daemon" -> daemon = value;
                    case "trivial" -> trivial = Boolean.parseBoolean(value);
                    case "sqlParams" -> sqlParams = !("off".equalsIgnoreCase(value)
                            || "false".equalsIgnoreCase(value));
                    case "dbKind" -> dbKind = value;
                    case "probeId" -> probeId = value;
                    default -> {
                        // 忽略未知参数，方便以后加参数不破坏旧启动脚本
                    }
                }
            }
        }

        if (scope == null) {
            scope = "";
        }
        if (daemon == null) {
            daemon = "";
        }
        while (daemon.endsWith("/")) {
            daemon = daemon.substring(0, daemon.length() - 1);
        }
        if (probeId == null || probeId.isBlank()) {
            probeId = "jvm-" + ProcessHandle.current().pid();
        }
        if (dbKind == null || dbKind.isBlank()) {
            dbKind = "mysql";
        }
        return new Config(scope, daemon, trivial, sqlParams, dbKind, probeId);
    }

    public boolean enabled() {
        return daemon != null && !daemon.isBlank();
    }
}
