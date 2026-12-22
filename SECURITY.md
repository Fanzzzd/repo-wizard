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

Repo Wizard filters text from the trial agent, Connect probes and checks before displaying it or storing it in receipts and task records. It replaces matching values with `[redacted]`. `rw doctor --json` does not print the environment.

- Names are compared in uppercase and split at `_` and `-`. A whole segment of `TOKEN`, `KEY`, `SECRET`, `PASSWORD`, `PASSWD`, `NONCE`, `CANARY`, `CREDENTIAL`, `CREDENTIALS`, `AUTH`, `AUTHORIZATION`, `APIKEY`, `PRIVATE`, `COOKIE`, `SESSION` or `BEARER` marks values of at least two bytes private. The endings `PASSWORD`, `PASSWD`, `TOKEN`, `SECRET` and `APIKEY` also match compound segments. This covers `PGPASSWORD=false`, `PGPASSWORD=on` and `AUTHORIZATION=abc123`. Neither `AUTHOR` nor `MONKEY` matches a secret segment.
- The exact settings `SSH_AUTH_SOCK`, `DESKTOP_SESSION`, `ZELLIJ_SESSION_NAME`, `XDG_SESSION_ID`, `XDG_SESSION_TYPE`, `XDG_SESSION_CLASS` and `NPM_CONFIG_ALWAYS_AUTH` use the ordinary length rule. There is no exception based on a value looking like a flag.
- Other inherited values are private by default at eight bytes, including `NODE_FIXTURE=abcdefgh`. Short Git author and committer identities stay visible. The only exceptions to the eight-byte rule are the exact structural and path-list names below.

```text
PATH HOME USER LOGNAME SHELL TERM COLORTERM TERM_PROGRAM TERM_PROGRAM_VERSION
LANG LC_ALL LC_CTYPE LC_COLLATE LC_MESSAGES LC_MONETARY LC_NUMERIC LC_TIME
PWD OLDPWD TMPDIR SHLVL _ DISPLAY EDITOR VISUAL PAGER TZ RW_STATE_DIR
CARGO_HOME CARGO_TARGET_DIR RUSTUP_HOME UV_CACHE_DIR UV_PYTHON_INSTALL_DIR
HOMEBREW_PREFIX HOMEBREW_CELLAR HOMEBREW_REPOSITORY
XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME XDG_RUNTIME_DIR
DYLD_LIBRARY_PATH DYLD_FALLBACK_LIBRARY_PATH LD_LIBRARY_PATH NODE_PATH
MANPATH INFOPATH GOPATH VIRTUAL_ENV CONDA_PREFIX NVM_DIR PNPM_HOME
```

- URL credentials override those exceptions. The filter also masks user information in output such as `svn+ssh://user:pass@host` and `//user:pass@host`, even without an environment match. It looks through the last `@` in the first 4,096 bytes of the authority. Without a scheme it requires a colon before that `@`.
- Streams are checked across reads, first as raw bytes and again as visible text after removing terminal controls and bidirectional formatting. Only numeric SGR color sequences may survive in the check terminal. Color inside a value does not prevent matching. The check summary parser reads the original output independently.
- A change involving a filename containing a matching value is refused. The reason names the variable whose value matched, never the value, for example `Cannot import a path that contains the value of the environment variable PGPASSWORD.` A short or common value such as `RAILS_ENV=development` can match an ordinary filename. Unset or rename that variable for the run. That sentence is written by Repo Wizard, so the filter leaves its fixed words intact. The variable name in it is still filtered. A hidden name in a stale-path notice is for display only. Connect withholds unsafe model IDs and filters model labels and error messages.
- **Process limits (C10).** The agent and checks inherit the environment and run with your OS permissions. They can read secrets, encode them (for example as base64, hex or URL escapes) or send them elsewhere. This filter cannot prevent exfiltration. Short unmatched values, transformed strings and secrets read from files may remain visible. The interactive shell, original file bytes and private copies used for Accept and Undo can contain secrets.
- Never commit API keys (`OPENAI_API_KEY`, signing keys, or tokens) into repository files or issue reports.

### Folder lock and recovery

One folder runs one trial at a time. The lock is a file under `/tmp/repo-wizard-locks-<uid>` on Unix, held by an open descriptor, so it is released when its process ends. After a crash the next start finds the folder entirely at its state before Accept or entirely after it, and reclaims leftover trial copies.
