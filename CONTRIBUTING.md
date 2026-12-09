# Contributing

Thanks for taking a look at RuntimeTrail (循迹).

## Development setup

Requirements:

- Node.js 20+
- JDK 17+
- Maven 3.8+
- Windows for the Electron desktop client; protocol, daemon, probe, and VS Code extension are cross-platform

```bash
npm install
npm run build
npm run agent:build
npm test
```

Useful commands:

```bash
npm run client:dev       # Electron client with DevTools
npm run e2e:demo         # built-in demo page (daemon required)
npm run e2e:game         # real Spring Boot + MyBatis trace (ports 8082/5174)
npm run build:ext        # VS Code extension
```

## Where to change what

| Area | Packages |
|---|---|
| Event schema, symbols, folding | `packages/protocol` |
| Trace reconstruction, HTTP API, static index | `packages/daemon` |
| Browser events and injection | `packages/probe-web` |
| Spring / MyBatis tracing | `packages/agent-java` |
| Node.js runtime tracing | `packages/node-probe` |
| Python runtime tracing | `packages/py-probe` |
| Go runtime tracing and AST instrumentation | `packages/go-probe` |
| Rust runtime tracing and `#[trace]` macro | `packages/rust-probe` |
| C / C++ runtime tracing | `packages/native-probe` |
| VS Code tree and commands | `packages/vscode-xunji` |
| Desktop UI, language detection, auto integration | `packages/desktop` |

Read [`docs/protocol-v1.md`](docs/protocol-v1.md) before changing an event field. Read the latest version file under [`docs/`](docs/) (currently [`docs/版本档案-0.3.11.md`](docs/版本档案-0.3.11.md)) before changing the desktop or trace pipeline.

## Pull request checklist

- [ ] `npm test` passes.
- [ ] New behavior has a test or a reproducible manual check.
- [ ] No credentials, local absolute paths, `.env` files, or generated build output are committed.
- [ ] Protocol changes update `docs/protocol-v1.md` and tests together.
- [ ] UI changes include a screenshot or a short before/after note.
- [ ] The PR description explains what was verified and what was not.

## Code style

- TypeScript: keep the existing ESM style; run the package build before submitting.
- Desktop renderer: native ES Modules, no framework; keep DOM changes scoped to the page module.
- Java Agent: do not log request bodies or secrets; use the existing redaction helpers.
- Keep protocol prefixes (`xunji`, `X-Xunji-*`, `com.xunji.*`) stable in the 0.3.x line.

## Security

Do not report vulnerabilities in a public issue. See [`SECURITY.md`](SECURITY.md).

