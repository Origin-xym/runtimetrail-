package com.xunji.agent;

import com.sun.tools.attach.VirtualMachine;
import com.sun.tools.attach.VirtualMachineDescriptor;

import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.Properties;

/**
 * 供桌面客户端调用的 attach helper。
 *
 * 用法：
 *   java -cp xunji-agent.jar com.xunji.agent.Attacher scan <project-root>
 *   java -cp xunji-agent.jar com.xunji.agent.Attacher attach <pid> <agent-jar> <agent-args>
 *
 * scan 只返回 user.dir 位于项目根目录内的 JVM，避免把 IDE、Maven、Gradle
 * 或无关服务当成后端。
 */
public final class Attacher {

    private Attacher() {
    }

    public static void main(String[] args) {
        try {
            if (args.length < 2) {
                System.err.println("usage: Attacher scan <project-root> | attach <pid> <agent-jar> [agent-args]");
                System.exit(2);
            }
            String command = args[0];
            if ("scan".equals(command)) {
                scan(args[1]);
            } else if ("attach".equals(command)) {
                if (args.length < 3) {
                    throw new IllegalArgumentException("attach 需要 pid 和 agent-jar");
                }
                attach(args[1], args[2], args.length > 3 ? args[3] : "");
            } else {
                throw new IllegalArgumentException("未知命令：" + command);
            }
        } catch (Throwable t) {
            System.err.println("attach helper failed: " + t);
            t.printStackTrace(System.err);
            System.exit(1);
        }
    }

    private static void scan(String projectRoot) {
        Path base = Paths.get(projectRoot).toAbsolutePath().normalize();
        long self = ProcessHandle.current().pid();
        StringBuilder out = new StringBuilder("[");
        boolean first = true;

        for (VirtualMachineDescriptor descriptor : VirtualMachine.list()) {
            if (String.valueOf(self).equals(descriptor.id())) continue;
            VirtualMachine vm = null;
            try {
                vm = VirtualMachine.attach(descriptor);
                Properties props = vm.getSystemProperties();
                String userDir = props.getProperty("user.dir", "");
                if (userDir.isBlank()) continue;

                Path dir = Paths.get(userDir).toAbsolutePath().normalize();
                if (!dir.startsWith(base)) continue;

                String javaCommand = props.getProperty("sun.java.command", "");
                if (!looksLikeApplication(javaCommand)) continue;

                if (!first) out.append(',');
                first = false;
                out.append('{')
                        .append("\"pid\":\"").append(escape(descriptor.id())).append("\",")
                        .append("\"display\":\"").append(escape(descriptor.displayName())).append("\",")
                        .append("\"userDir\":\"").append(escape(userDir)).append("\",")
                        .append("\"command\":\"").append(escape(javaCommand)).append("\",")
                        .append("\"agent\":").append("true".equalsIgnoreCase(props.getProperty("xunji.agent")))
                        .append('}');
            } catch (Throwable ignored) {
                // 目标 JVM 可能禁止 attach；跳过，不影响其他进程
            } finally {
                if (vm != null) {
                    try {
                        vm.detach();
                    } catch (Throwable ignored) {
                        // ignore
                    }
                }
            }
        }
        out.append(']');
        System.out.println(out);
    }

    private static boolean looksLikeApplication(String javaCommand) {
        String cmd = javaCommand == null ? "" : javaCommand.toLowerCase();
        if (cmd.isBlank()) return false;
        return !cmd.contains("org.apache.maven")
                && !cmd.contains("mavencli")
                && !cmd.contains("gradle")
                && !cmd.contains("plexus")
                && !cmd.contains("surefire")
                && !cmd.contains("kotlin.daemon")
                && !cmd.contains("com.xunji.agent.attacher");
    }

    private static void attach(String pid, String agentJar, String agentArgs) throws Exception {
        VirtualMachine vm = VirtualMachine.attach(pid);
        try {
            vm.loadAgent(agentJar, agentArgs);
        } finally {
            try {
                vm.detach();
            } catch (Throwable ignored) {
                // ignore
            }
        }
    }

    private static String escape(String value) {
        if (value == null) return "";
        StringBuilder sb = new StringBuilder(value.length() + 8);
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '\\' -> sb.append("\\\\");
                case '"' -> sb.append("\\\"");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
                }
            }
        }
        return sb.toString();
    }
}
