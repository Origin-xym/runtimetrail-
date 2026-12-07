# Security Policy

## Supported versions

The current public line is `0.2.x`. Security fixes are applied to the latest release.

## Reporting a vulnerability

Please do not open a public issue with credentials, tokens, private source code, or customer data.

Use GitHub's **Private vulnerability reporting** for this repository. If that is unavailable, contact the maintainer through the GitHub profile listed on the repository.

Include:

- affected version and component;
- minimal reproduction;
- impact and prerequisites;
- whether the issue requires a local attacker or a malicious project.

## Data handling model

- The daemon binds to `127.0.0.1` and is not intended for remote exposure.
- Trace events are kept in memory by default; JSONL export is explicit.
- Browser and Java probes redact sensitive argument names before reporting; SQL parameters can be disabled with `sqlParams=off`.
- The desktop app stores model API keys with Electron `safeStorage`.
- Agent login state (CodeBuddy / Doubao) stays in each CLI's own user directory and is not part of this repository.

Do not commit `%APPDATA%\Xunji\config.json`, `.env` files, certificates, private keys, or real trace exports.
