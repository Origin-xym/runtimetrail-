//! 循迹 Rust 运行时探针。
//!
//! 用法：
//!
//! ```ignore
//! #[xunji_probe::trace]
//! fn summarize(platform: &str) -> i32 { 60 }
//! ```
//!
//! 宏会展开成 `enter` / `Drop` 两条事件；符号格式 `src/foo.rs#summarize`，
//! 与静态索引的相对路径别名对齐。

use std::cell::RefCell;
use std::env;
use std::io::Write;
use std::net::TcpStream;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub use xunji_macro::trace;

struct Config {
    enabled: bool,
    daemon_host: String,
    daemon_port: u16,
    probe_id: String,
    probe_name: String,
    entry_only: bool,
    entries: Vec<String>,
}

static CONFIG: OnceLock<Config> = OnceLock::new();
static SEQ: AtomicI64 = AtomicI64::new(0);
static START: OnceLock<Instant> = OnceLock::new();
static TX: OnceLock<Sender<String>> = OnceLock::new();
static DROPPED: AtomicU64 = AtomicU64::new(0);

fn parse_daemon(raw: &str) -> (String, u16) {
    let trimmed = raw.trim_end_matches('/');
    let without_scheme = trimmed.strip_prefix("http://").unwrap_or(trimmed);
    match without_scheme.rsplit_once(':') {
        Some((host, port)) => (host.to_string(), port.parse().unwrap_or(9527)),
        None => (without_scheme.to_string(), 9527),
    }
}

fn env_or(name: &str, fallback: &str) -> String {
    match env::var(name) {
        Ok(v) if !v.is_empty() => v,
        _ => fallback.to_string(),
    }
}

fn env_flag(name: &str, fallback: bool) -> bool {
    match env::var(name) {
        Ok(v) if !v.is_empty() => !matches!(v.to_lowercase().as_str(), "0" | "false" | "no" | "off"),
        _ => fallback,
    }
}

fn config() -> &'static Config {
    CONFIG.get_or_init(|| {
        let daemon = env_or("XUNJI_DAEMON", "http://127.0.0.1:9527");
        let (host, port) = parse_daemon(&daemon);
        let entries = env_or("XUNJI_RUST_ENTRY", "")
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let cfg = Config {
            enabled: env_flag("XUNJI_RUST_ENABLE", true),
            daemon_host: host,
            daemon_port: port,
            probe_id: env_or("XUNJI_RUST_PROBE_ID", &format!("rs-{}", std::process::id())),
            probe_name: env_or("XUNJI_RUST_NAME", "rust"),
            entry_only: env_flag("XUNJI_RUST_ENTRY_ONLY", true),
            entries,
        };
        START.get_or_init(Instant::now);
        cfg
    })
}

fn next_id(prefix: char) -> String {
    static ID_SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}{:x}{:x}", prefix, nanos, seq)
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn mono_us() -> u128 {
    START.get_or_init(Instant::now).elapsed().as_micros()
}

fn esc(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    for ch in raw.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

fn envelope(kind: &str, trace_id: &str, span_id: &str, extra: &str) -> String {
    let cfg = config();
    let seq = SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    let mut out = String::with_capacity(256);
    out.push_str("{\"v\":1,\"probe\":{\"id\":\"");
    out.push_str(&esc(&cfg.probe_id));
    out.push_str("\",\"lang\":\"rust\",\"kind\":\"agent\",\"name\":\"");
    out.push_str(&esc(&cfg.probe_name));
    out.push_str("\",\"pid\":");
    out.push_str(&std::process::id().to_string());
    out.push_str("},\"traceId\":\"");
    out.push_str(trace_id);
    out.push_str("\",\"spanId\":\"");
    out.push_str(span_id);
    out.push_str("\",\"type\":\"");
    out.push_str(kind);
    out.push_str("\",\"ts\":");
    out.push_str(&now_ms().to_string());
    out.push_str(",\"mono\":");
    out.push_str(&mono_us().to_string());
    out.push_str(",\"seq\":");
    out.push_str(&seq.to_string());
    out.push_str(",\"thread\":\"tid-");
    out.push_str(&thread_id().to_string());
    out.push('"');
    out.push_str(extra);
    out.push('}');
    out
}

thread_local! {
    static TID: u64 = {
        static NEXT_TID: AtomicU64 = AtomicU64::new(0);
        NEXT_TID.fetch_add(1, Ordering::Relaxed) + 1
    };
}

fn thread_id() -> u64 {
    TID.with(|v| *v)
}

fn sender() -> Option<&'static Sender<String>> {
    let cfg = config();
    if !cfg.enabled {
        return None;
    }
    Some(TX.get_or_init(|| {
        let (tx, rx) = channel::<String>();
        thread::spawn(move || {
            let cfg = config();
            let mut batch: Vec<String> = Vec::with_capacity(50);
            loop {
                match rx.recv_timeout(Duration::from_millis(200)) {
                    Ok(line) => {
                        batch.push(line);
                        if batch.len() >= 50 {
                            post(&cfg, &batch);
                            batch.clear();
                        }
                    }
                    Err(_) => {
                        if !batch.is_empty() {
                            post(&cfg, &batch);
                            batch.clear();
                        }
                    }
                }
            }
        });
        tx
    }))
}

fn post(cfg: &Config, batch: &[String]) {
    let body = format!("[{}]", batch.join(","));
    let addr = format!("{}:{}", cfg.daemon_host, cfg.daemon_port);
    let Ok(mut stream) = TcpStream::connect(&addr) else {
        return;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let request = format!(
        "POST /v1/events HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        addr,
        body.len(),
        body
    );
    let _ = stream.write_all(request.as_bytes());
    let _ = stream.flush();
}

fn send(line: String) {
    if let Some(tx) = sender() {
        if tx.send(line).is_err() {
            DROPPED.fetch_add(1, Ordering::Relaxed);
        }
    }
}

#[derive(Clone, Debug)]
struct Ctx {
    trace_id: String,
    span_id: String,
}

thread_local! {
    static STACK: RefCell<Option<Ctx>> = const { RefCell::new(None) };
}

fn strip_ext(file: &str) -> String {
    let no_ext = file.strip_suffix(".rs").unwrap_or(file);
    no_ext.replace('\\', "/")
}

fn is_entry(symbol: &str) -> bool {    let cfg = config();
    if cfg.entries.is_empty() {
        return true;
    }
    cfg.entries
        .iter()
        .any(|e| symbol == e || symbol.ends_with(&format!("#{}", e)) || symbol.contains(e.as_str()))
}

/// 进入一段逻辑，返回的 guard 在 Drop 时上报退出事件。
pub fn enter_typed(file: &'static str, name: &'static str, type_name: Option<&str>) -> Guard {
    let cfg = config();
    if !cfg.enabled {
        return Guard { ctx: None, prev: None, symbol: String::new(), start: Instant::now() };
    }
    let symbol = match type_name {
        Some(t) => format!("{}.{}#{}", strip_ext(file), t, name),
        None => format!("{}#{}", strip_ext(file), name),
    };
    let parent = STACK.with(|s| s.borrow().clone());

    let ctx = match &parent {
        Some(p) if !(cfg.entry_only && !cfg.entries.is_empty() && is_entry(&symbol)) => Ctx {
            trace_id: p.trace_id.clone(),
            span_id: next_id('s'),
        },
        Some(_) => Ctx {
            trace_id: next_id('r'),
            span_id: next_id('s'),
        },
        None => {
            if cfg.entry_only && !cfg.entries.is_empty() && !is_entry(&symbol) {
                return Guard { ctx: None, prev: None, symbol, start: Instant::now() };
            }
            Ctx { trace_id: next_id('r'), span_id: next_id('s') }
        }
    };

    let parent_span = parent
        .as_ref()
        .filter(|p| p.trace_id == ctx.trace_id)
        .map(|p| p.span_id.clone());

    let extra = match &parent_span {
        Some(span) => format!(",\"symbol\":\"{}\",\"parentSpanId\":\"{}\"", esc(&symbol), span),
        None => format!(",\"symbol\":\"{}\"", esc(&symbol)),
    };
    send(envelope("call.enter", &ctx.trace_id, &ctx.span_id, &extra));

    STACK.with(|s| *s.borrow_mut() = Some(ctx.clone()));
    Guard { ctx: Some(ctx), prev: parent, symbol, start: Instant::now() }
}

/// 简化入口：没有类型名时用。
pub fn enter(file: &'static str, name: &'static str) -> Guard {
    enter_typed(file, name, None)
}

pub struct Guard {
    ctx: Option<Ctx>,
    prev: Option<Ctx>,
    symbol: String,
    start: Instant,
}

impl Guard {
    /// 手动标记错误，Drop 时会带上。
    pub fn fail(&mut self, err: &str) {
        if let Some(ctx) = &self.ctx {
            let extra = format!(
                ",\"symbol\":\"{}\",\"durUs\":{},\"err\":\"{}\"",
                esc(&self.symbol),
                self.start.elapsed().as_micros(),
                esc(err)
            );
            send(envelope("call.exit", &ctx.trace_id, &ctx.span_id, &extra));
            self.ctx = None;
        }
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Some(ctx) = self.ctx.take() {
            let extra = format!(
                ",\"symbol\":\"{}\",\"durUs\":{}",
                esc(&self.symbol),
                self.start.elapsed().as_micros()
            );
            send(envelope("call.exit", &ctx.trace_id, &ctx.span_id, &extra));
        }
        let prev = self.prev.take();
        STACK.with(|s| *s.borrow_mut() = prev);
    }
}

/// 当前 trace/span，便于日志关联。
pub fn current_context() -> Option<(String, String)> {
    STACK.with(|s| s.borrow().as_ref().map(|c| (c.trace_id.clone(), c.span_id.clone())))
}

/// 进程启动时发 hello，退出前调一次 flush。
pub fn hello() {
    let cfg = config();
    if !cfg.enabled {
        return;
    }
    send(envelope("probe.hello", "-", "-", ""));
}

pub fn flush() {
    if !config().enabled {
        return;
    }
    send(envelope("probe.bye", "-", "-", ""));
    thread::sleep(Duration::from_millis(250));
}
