# RuntimeTrail (循迹)

> Runtime evidence for AI-written code.

RuntimeTrail records what actually happened when a feature runs: browser interactions, HTTP calls, Spring entry points, method calls, and MyBatis SQL. It reconstructs the call path by `traceId`, maps symbols back to source lines, and lets a local or hosted LLM explain the code along that path.

The desktop client can also read a codebase statically: project tree, read-only source, syntax highlighting, and right-click AI explanations.

## Download

Windows installers and the standalone Java Agent are published on [GitHub Releases](../../releases). Installers are not committed to Git; pushing a `v*` tag triggers GitHub Actions to build and attach them to the release.

## How it works

```text
Browser probe / Java Agent
        │  real events
        ▼
Local daemon (127.0.0.1:9527)
  split by traceId · rebuild by parentSpanId · fold loops · resolve source lines
        │
        ├─ Electron desktop client
        └─ VS Code extension
                 │
                 ▼
       AI explanation (OpenAI-compatible API, CodeBuddy CLI, or Doubao CLI)
```

- **Browser probe**: captures clicks, inputs, submits, component chains, fetch/XHR, and SPA navigation; injects `X-Xunji-Trace-Id`.
- **Java Agent**: ByteBuddy instrumentation for Spring `DispatcherServlet`, method enter/exit, MyBatis SQL, and thread-pool context propagation.
- **Daemon**: in-memory trace store, call-tree reconstruction, loop folding, static symbol index, debug dashboard, and demo page.
- **Desktop client**: project reading, syntax highlighting, selection-aware AI explanations, trace viewer, auto-integration on project open, local agent management. Opening a project scans its language mix, starts the daemon, a probe-enabled Vite server, and auto-runs Node / Python / Go / Rust / C probes in temporary instrumented copies. If the Java backend is not running, it starts it from an executable jar, Maven wrapper or Gradle wrapper, attaches the agent to the JVM, and opens the frontend page once the backend port is listening.
- **VS Code extension**: trace tree, jump to source, copy an explanation prompt, optional `vscode.lm`.

## Repository layout

```text
runtimetrail/
├─ packages/
│  ├─ protocol/       event schema, validation, symbols, folding, session rules
│  ├─ daemon/         HTTP API, in-memory store, trace reconstruction, static index
│  ├─ probe-web/      browser probe, Vite plugin, zero-config dev launcher
│  ├─ py-probe/       Python runtime probe (sys.monitoring + PYTHONPATH)
│  ├─ node-probe/     Node.js runtime probe (--require + Module._load)
│  ├─ go-probe/       Go runtime library and go/ast instrumenter
│  ├─ rust-probe/     Rust runtime crate and #[trace] attribute macro
│  ├─ native-probe/   C / C++ XUNJI_BEGIN/END macros
│  ├─ agent-java/     Java agent (ByteBuddy + MyBatis)
│  ├─ vscode-xunji/   VS Code extension
│  └─ desktop/        Electron desktop client, language scan, auto integration
├─ scripts/           demo and real-project E2E
├─ docs/              protocol, integration guide, progress, version archive
└─ package.json       npm workspaces root
```

## Quick start

Requirements: Node.js 20+, JDK 17+, Maven 3.8+.

```bash
git clone https://github.com/Origin-xym/runtimetrail-.git
cd runtimetrail-
npm install
npm run build
npm run agent:build
```

Start the daemon:

```bash
npm start -- --port 9527 --workspace "D:\path\to\your-project"
```

Open the dashboard at <http://127.0.0.1:9527/> or the built-in demo at <http://127.0.0.1:9527/demo>.

Start the desktop client:

```bash
npm run client
```

Build a Windows installer:

```bash
npm run pack:win
```

The installer is written to `packages/desktop/release/`.

For a real Java backend, attach the agent at JVM startup:

```bash
java -javaagent:D:/path/to/runtimetrail/packages/agent-java/target/xunji-agent.jar=scope=com.example,daemon=http://127.0.0.1:9527,sqlParams=on \
  -jar target/your-app.jar \
  --server.port=8082
```

A plain `java -jar` does not load the agent. The browser probe must also be injected, otherwise the daemon sees HTTP events but no JVM entry node.

## Current status

| Module | Status |
|---|---|
| `@xunji/protocol` | Stable event schema; unit tests |
| `@xunji/daemon` | HTTP API, in-memory store, reconstruction, dashboard, demo |
| `@xunji/probe-web` | Browser probe v3; demo E2E passing |
| `xunji-agent` | Spring Boot + MyBatis real-project trace verified |
| `xunji-py-probe` | `sys.monitoring` runtime probe; verified on a long-running collector |
| `xunji-node-probe` | `--require` preload; 4-step chain verified on the example project |
| `xunji-go-probe` | Runtime library + `go/ast` instrumenter; example hits 2 source lines |
| `xunji-rust-probe` | `#[trace]` attribute macro + thread-local stack |
| `xunji-native-probe` | `XUNJI_BEGIN/END` macros + C++ RAII guard |
| `xunji-vscode` | Trace tree, source jump, prompt copy, optional `vscode.lm` |
| `@xunji/desktop` | Project reading, AI guide, traces, language scan + five-language auto-integration on project open, NSIS installer |

## Privacy and security

- The daemon listens on `127.0.0.1` only.
- Events are in memory by default; export JSONL is explicit.
- Sensitive argument names are redacted before reporting.
- The desktop app stores model API keys with Electron `safeStorage`.
- Agent login state stays in each CLI's own user directory and is not stored in this repository.

## Documentation

- [Docs index](docs/README.md)
- [Release process (Chinese)](docs/发布流程.md)
- [Protocol v1](docs/protocol-v1.md)
- [Integration guide (Chinese)](docs/接入指南.md)
- [Version archive 0.3.10 (Chinese)](docs/版本档案-0.3.10.md)
- [Desktop client](packages/desktop/README.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)

## Name

- Chinese product name: **循迹**
- English repository/product name: **RuntimeTrail**
- Existing code and protocol prefixes keep `xunji` (`@xunji/*`, `com.xunji.*`, `X-Xunji-*`) for compatibility in the 0.3.x line.

## License

MIT. See [`LICENSE`](LICENSE).

