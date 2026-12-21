# Security Policy

## Supported versions

Security fixes are applied to the latest minor release on `main`.

## Reporting a vulnerability

Please do not open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via GitHub Security Advisories:
https://github.com/Fanzzzd/repo-wizard/security/advisories/new

Include:

- Affected component (desktop app, Tauri IPC command, `rw tui`, `rw` CLI, or release packaging) and version.
- Minimal reproduction steps or proof-of-concept.
- Assessed impact (a write in the user's folder before Accept, a wrong `passed` verdict, path traversal, command injection, credential exposure, etc.).

## Trust model

Repo Wizard runs a coding agent and a check command for the user. The desktop app, `rw tui` and `rw run` share one trial engine with the properties below.

### What the engine does

- **Trial isolation.** The agent process starts in a private copy of the folder, never in the folder itself. The check, and the optional setup command before it, run in a second, fresh copy that no agent process used and that holds the base files plus the captured change. Copies live outside the folder under `~/.repo-wizard/state` (or `RW_STATE_DIR`), in a directory owned by the user with mode 0700.
- **Folder untouched until Accept.** From Run until Accept, Repo Wizard writes nothing in the user's folder. Accept writes every file of the change or none. Undo restores the exact previous bytes and modes.
- **Pinned check.** The check command and the setup command are fixed before the agent starts. The agent and the change cannot replace them.
- **Verdict from observed facts.** The verdict is one of the 12 states in the [verdict table](README.md#verdict-table). It is computed from the exit code, the parsed check output, the diff and the folder fingerprint. Agent text does not affect it. Only `passed` shows the green mark. A change that edits existing test files or check configuration never gets `passed`.
- **Bound verdict.** A verdict belongs to one folder state and one `diff_sha256`. If the folder changes, the result is `stale` and Accept is refused.
- **Import rules.** Accept never writes under `.git/`. A symlink that points outside the folder, a special file and a file over 10 MiB are refused. A folder with submodules or a nested repository is refused before the agent starts.
- **Untrusted text.** Agent output, check output, file names and diff content are displayed as inert text. Escape sequences, control characters and markup are shown as text or dropped. Colour may survive in check output only.

### Trust acknowledgment

Discovery only looks for executables. Connect runs the agent in an empty private directory to list models. Before the first connection or run in a folder, the user must acknowledge the following notice.

> A trial copy is not a sandbox. Agent, setup and check commands run with your OS permissions. They can affect things outside this folder. Undo cannot reverse those effects.

The desktop app and `rw tui` ask once per folder. `rw run` needs `--trust`. Without a recorded acknowledgment a non-interactive run starts no agent and exits 14. Acknowledgments are stored in `~/.repo-wizard/state/trust.json`.

### Permission boundary

- An ACP permission request that names a path outside the trial copy is denied. Nothing is approved for the user's folder.
- Other permission requests are allowed, or shown to the user when **Ask me before the agent uses a tool** is on.
- This covers the requests an agent chooses to send. It does not confine the agent process.

### Limits

- **A trial copy is not a sandbox.** It separates files. It does not restrict a process.
- **Commands run with the user's permissions.** The agent, the setup command and the check can read and change files outside the folder, use the network and start other programs.
- **Effects outside the folder are not undone.** Accept and Undo cover the files of the change inside the folder.
- **A check pass is not proof of correctness.** `passed` reports what the check command did on this change.
- A Git worktree separates files. It does not restrict commands.
- Agent providers may receive code and may charge for each run.
- `rw run --responses-url` and its `--hybrid` and `--terminal-mode` flags are benchmark modes that edit in place. Use them only in a trusted, isolated container.

### Secret hygiene

- The value of an environment variable whose name contains `TOKEN`, `KEY`, `SECRET`, `PASSWORD`, `CREDENTIAL` or `AUTH` is replaced with `[redacted]` in receipts, check output, agent output, error messages and stored task state. `rw doctor --json` prints no environment values.
- This is a filter by variable name. A secret under another name, or one a command reads from a file and prints, is not caught. Report any case where a matching value appears in an output.
- The agent and the check inherit the user's environment. A secret in the environment is readable by them.
- Never commit API keys (`OPENAI_API_KEY`, signing keys, or tokens) into repository files or issue reports.

### Folder lock and recovery

One folder runs one trial at a time. The lock is a file under `/tmp/repo-wizard-locks-<uid>` on Unix, held by an open descriptor, so it is released when its process ends. After a crash the next start finds the folder entirely at its state before Accept or entirely after it, and reclaims leftover trial copies.
