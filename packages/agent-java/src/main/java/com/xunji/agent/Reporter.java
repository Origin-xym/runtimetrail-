package com.xunji.agent;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 异步批量上报：50 条或 200ms 一批，POST /v1/events。
 * 守护进程不可用时丢弃批次并计数；本地队列满 5000 条时丢最旧的。
 */
public final class Reporter {

    private static final int QUEUE_CAPACITY = 5000;
    private static final int BATCH_SIZE = 50;
    private static final int MAX_EVENT_BYTES = 8192;
    private static final BlockingQueue<Event> QUEUE = new ArrayBlockingQueue<>(QUEUE_CAPACITY);
    private static final AtomicLong SEQ = new AtomicLong();
    private static final AtomicLong DROPPED = new AtomicLong();
    private static final AtomicLong SENT = new AtomicLong();

    private static volatile Config config;
    private static volatile String probeJson = "{\"id\":\"jvm-0\",\"lang\":\"java\",\"kind\":\"agent\"}";
    private static volatile boolean running;
    private static volatile long lastErrorAt;
    private static HttpClient client;
    private static Thread worker;

    private Reporter() {
    }

    public static void init(Config cfg) {
        config = cfg;
        probeJson = "{\"id\":" + Json.quote(cfg.probeId)
                + ",\"lang\":\"java\",\"kind\":\"agent\"}";
        if (!cfg.enabled()) {
            Log.info("daemon is empty, reporting disabled");
            return;
        }
        try {
            client = HttpClient.newBuilder()
                    .connectTimeout(Duration.ofSeconds(1))
                    .build();
            running = true;
            worker = new Thread(Reporter::loop, "xunji-reporter");
            worker.setDaemon(true);
            worker.start();
        } catch (Throwable t) {
            Log.error("reporter init failed", t);
        }
    }

    public static Config config() {
        return config;
    }

    public static String dbKind() {
        return config == null ? "mysql" : config.dbKind;
    }

    public static boolean sqlParams() {
        return config == null || config.sqlParams;
    }

    public static void hello() {
        if (config == null) {
            return;
        }
        String meta = "{\"langVersion\":" + Json.quote(System.getProperty("java.version"))
                + ",\"scope\":" + Json.quote(config.scope)
                + ",\"agentVersion\":" + Json.quote(config.agentVersion)
                + ",\"sqlParams\":" + Json.quote(config.sqlParams ? "on" : "off")
                + ",\"pid\":" + ProcessHandle.current().pid() + "}";
        enqueue(new Event("probe.hello", "-", Ids.span(), null, ",\"meta\":" + meta));
    }

    public static void bye() {
        if (config == null) {
            return;
        }
        enqueue(new Event("probe.bye", "-", Ids.span(), null,
                ",\"meta\":{\"reason\":\"shutdown\"}"));
    }

    public static void entry(String traceId, String spanId, String parentSpanId,
                             String method, String path, String query, String thread) {
        String body = ",\"method\":" + Json.quote(method)
                + ",\"path\":" + Json.quote(path)
                + ",\"query\":" + Json.quote(query)
                + ",\"thread\":" + Json.quote(thread);
        enqueue(new Event("entry", traceId, spanId, parentSpanId, body));
    }

    public static void callEnter(String traceId, String spanId, String parentSpanId,
                                 String symbol, String[] args, boolean truncated) {
        StringBuilder arr = new StringBuilder("[");
        if (args != null) {
            for (int i = 0; i < args.length; i++) {
                if (i > 0) {
                    arr.append(',');
                }
                arr.append(Json.quote(args[i]));
            }
        }
        arr.append(']');
        String body = ",\"symbol\":" + Json.quote(symbol)
                + ",\"callKind\":\"method\""
                + ",\"args\":" + arr
                + ",\"argsTruncated\":" + truncated
                + ",\"thread\":" + Json.quote(Thread.currentThread().getName());
        enqueue(new Event("call.enter", traceId, spanId, parentSpanId, body));
    }

    public static void callExit(String traceId, String spanId, String symbol,
                                long durUs, Throwable thrown) {
        String err = "null";
        if (thrown != null) {
            String msg = thrown.getMessage();
            err = Json.quote(thrown.getClass().getName() + (msg == null ? "" : ": " + msg));
        }
        String body = ",\"symbol\":" + Json.quote(symbol)
                + ",\"durUs\":" + durUs
                + ",\"err\":" + err;
        enqueue(new Event("call.exit", traceId, spanId, null, body));
    }

    public static void db(String mapperSymbol, String sql, String paramsJson,
                          int rowCount, long durUs) {
        if (config == null || !TraceContext.active()) {
            return;
        }
        String traceId = TraceContext.currentTraceId();
        String parent = TraceContext.currentSpan();
        StringBuilder body = new StringBuilder(256);
        body.append(",\"mapperSymbol\":").append(Json.quote(mapperSymbol));
        body.append(",\"dbKind\":").append(Json.quote(config.dbKind));
        body.append(",\"sql\":").append(Json.quote(sql));
        if (paramsJson != null) {
            body.append(",\"params\":").append(paramsJson);
        }
        body.append(",\"rowCount\":").append(rowCount);
        body.append(",\"durUs\":").append(durUs);
        enqueue(new Event("db.exec", traceId, Ids.span(), parent, body.toString()));
    }

    private static void enqueue(Event event) {
        if (config == null || !config.enabled()) {
            return;
        }
        event.seq = SEQ.incrementAndGet();
        if (!QUEUE.offer(event)) {
            QUEUE.poll();
            DROPPED.incrementAndGet();
            QUEUE.offer(event);
        }
    }

    private static void loop() {
        while (running) {
            Event first;
            try {
                first = QUEUE.poll(200, TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                if (!running) {
                    break;
                }
                continue;
            }
            if (first == null) {
                continue;
            }
            List<Event> batch = new ArrayList<>(BATCH_SIZE);
            batch.add(first);
            QUEUE.drainTo(batch, BATCH_SIZE - 1);
            send(batch);
        }
    }

    private static void send(List<Event> batch) {
        if (client == null || config == null || !config.enabled()) {
            return;
        }

        StringBuilder body = new StringBuilder("[");
        int count = 0;
        for (Event event : batch) {
            String json = event.toJson(probeJson);
            if (json.getBytes(StandardCharsets.UTF_8).length > MAX_EVENT_BYTES) {
                DROPPED.incrementAndGet();
                continue;
            }
            if (count > 0) {
                body.append(',');
            }
            body.append(json);
            count++;
        }
        if (count == 0) {
            return;
        }
        body.append(']');

        HttpRequest request;
        try {
            request = HttpRequest.newBuilder()
                    .uri(URI.create(config.daemon + "/v1/events"))
                    .timeout(Duration.ofSeconds(3))
                    .header("Content-Type", "application/json; charset=utf-8")
                    .POST(HttpRequest.BodyPublishers.ofString(body.toString(), StandardCharsets.UTF_8))
                    .build();
        } catch (Throwable t) {
            DROPPED.addAndGet(count);
            error("build request", t);
            return;
        }

        for (int attempt = 0; attempt < 3; attempt++) {
            try {
                HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
                int code = response.statusCode();
                if (code == 204 || code == 200) {
                    SENT.addAndGet(count);
                    return;
                }
                if (code == 429) {
                    sleep(300L * (attempt + 1));
                    continue;
                }
                DROPPED.addAndGet(count);
                error("daemon http " + code, null);
                return;
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                DROPPED.addAndGet(count);
                return;
            } catch (Throwable t) {
                if (attempt == 2) {
                    DROPPED.addAndGet(count);
                    error("daemon unreachable", t);
                } else {
                    sleep(200L);
                }
            }
        }
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static void error(String msg, Throwable t) {
        long now = System.currentTimeMillis();
        if (now - lastErrorAt < 10_000L) {
            return;
        }
        lastErrorAt = now;
        if (t == null) {
            Log.info(msg + " (dropped=" + DROPPED.get() + ")");
        } else {
            Log.errorOnce(msg, t);
        }
    }

    /** 关闭钩子调用：发 bye，停线程，尽量把队列里的事件送出去。 */
    public static void shutdown() {
        if (config == null) {
            return;
        }
        bye();
        running = false;
        if (worker != null) {
            worker.interrupt();
            try {
                worker.join(1200);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
        long end = System.currentTimeMillis() + 1500;
        while (!QUEUE.isEmpty() && System.currentTimeMillis() < end) {
            List<Event> batch = new ArrayList<>(BATCH_SIZE);
            QUEUE.drainTo(batch, BATCH_SIZE);
            if (!batch.isEmpty()) {
                send(batch);
            }
        }
        Log.info("reporter stopped sent=" + SENT.get() + " dropped=" + DROPPED.get());
    }
}
