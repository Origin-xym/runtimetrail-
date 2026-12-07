package com.xunji.agent;

/** 一条协议事件。body 是已经拼好的 JSON 字段片段（以逗号开头）。 */
public final class Event {

    public final String type;
    public final String traceId;
    public final String spanId;
    public final String parentSpanId;
    public final String body;
    public final long ts;
    public final long mono;
    public long seq;

    public Event(String type, String traceId, String spanId, String parentSpanId, String body) {
        this.type = type;
        this.traceId = traceId;
        this.spanId = spanId;
        this.parentSpanId = parentSpanId;
        this.body = body == null ? "" : body;
        this.ts = System.currentTimeMillis();
        this.mono = System.nanoTime();
    }

    public String toJson(String probeJson) {
        StringBuilder sb = new StringBuilder(256 + body.length());
        sb.append("{\"v\":1,\"probe\":").append(probeJson);
        sb.append(",\"traceId\":").append(Json.quote(traceId));
        sb.append(",\"spanId\":").append(Json.quote(spanId));
        if (parentSpanId != null && !parentSpanId.isBlank()) {
            sb.append(",\"parentSpanId\":").append(Json.quote(parentSpanId));
        }
        sb.append(",\"type\":").append(Json.quote(type));
        sb.append(",\"ts\":").append(ts);
        sb.append(",\"mono\":").append(mono);
        sb.append(",\"seq\":").append(seq);
        sb.append(body);
        return sb.append('}').toString();
    }
}
