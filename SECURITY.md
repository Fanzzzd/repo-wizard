# Security Policy

## Supported versions

Security fixes are applied to the latest minor release on `main`.

## Reporting a vulnerability

Please do not open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via GitHub Security Advisories:
https://github.com/Fanzzzd/repo-wizard/security/advisories/new

Include:

- Affected component (desktop app, Tauri IPC command, `rw` CLI, or release packaging) and version.
- Minimal reproduction steps or proof-of-concept.
- Assessed impact (path traversal, command injection, credential exposure, etc.).

## Scope notes

- Repo Wizard executes user-configured verification commands, shell PTYs, and local ACP agents inside the selected workspace.
- `--terminal-mode` in `rw run` is intended for isolated containers; avoid enabling it on untrusted prompts directly on a host workstation.
- Never commit API keys (`OPENAI_API_KEY`, signing keys, or tokens) into repository files or issue reports.
