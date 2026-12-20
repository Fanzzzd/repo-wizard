<p align="center">
  <img src="docs/assets/banner.png" alt="Repo Wizard — Pick files. Ask any AI. Review every change.">
</p>

<p align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases">Desktop releases</a> ·
  <a href="#try-the-workspace">Try the sample</a> ·
  <a href="#rw-cli">rw CLI</a> ·
  <a href="docs/README.zh-CN.md">简体中文</a>
</p>

# Repo Wizard

Repo Wizard is a desktop workspace for turning AI replies into changes you can review. Read a file while you write the prompt. Use the AI chat you already have, or connect local coding agents. If you like one agent’s implementation and another’s tests, keep both.

## Try the workspace

[Download a desktop release](https://github.com/Fanzzzd/repo-wizard/releases) for macOS, Windows or Linux. These screenshots show this checkout. For features newer than the latest release, [build from source](CONTRIBUTING.md#local-development).

To try the browser sample, run these commands from the repository with Node 22+ and pnpm 10+.

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

[Open the local sample](http://localhost:1420/?demo=1) while the server runs. It includes a small webhook sender and two scripted proposals. No account or agent required. Sample files stay in memory. Copy uses your clipboard.

![Three resizable panes with selected files and token estimates, the original sender in Monaco and a prompt ready to copy.](docs/assets/workspace.png)

### Use any AI chat

1. **Choose context.** In the desktop app, open a repository. Click a filename to read it and check the box to include it. Click **Full** to send an outline instead. Sort selected files by token count to find the expensive ones. **Related files** shows dependencies and **Signals** suggests tasks based on imports and Git history when available.
2. **Compose.** Use **Edit** for changes or **Q&A** for explanations. Add a file tree, a Git diff, captured terminal output or your own instructions under **Manage**. The inline estimate counts files and instructions. **Preview** shows the assembled prompt and its estimated size.
3. **Generate & Copy Prompt.** Send the prompt to your chat, then paste the full Markdown reply into **Paste response** and click **Review**. For a quick browser walkthrough, use **Try example**. The sample accepts whole-file replacements for existing sample files. Desktop also supports unified diffs and search/replace blocks.

Drag a divider to resize a pane. Double-click to reset it. Use `⌘P` to find a file or `⌘K` for commands. On Windows and Linux, use Ctrl.

## Compare two approaches

In the sample, open **Patch Arena**. Both proposals retry a webhook after a 504. Look at line 6. A uses the event ID. B generates a UUID once per call. Both reuse the key on an HTTP retry, but only A reuses it if the queue delivers the same event again.

![Patch Arena with A selected for the sender, B for the test, and the shared retry policy included.](docs/assets/compare.png)

Choose **Use A** for `deliver.js`, **Use B** for `deliver.test.js`, and **Use shared version** for `retry.js`. B’s test checks that two HTTP attempts use the same key. It still misses queue redelivery. A test for that case would call `deliver()` twice with the same event.

### Connect a local agent

In the desktop composer, choose **Agent** or **Compare**, then **Set up agents**. Probe a trusted Agent Client Protocol (ACP) command such as `opencode acp`. Selecting or probing a provider can start a local executable. It retains its operating-system permissions. Providers may receive code and charge for each run.

- **Agent** requests one patch or answers a question. With **Auto-verify** enabled and a check command present, **Run & Verify** builds its own context, temporarily writes changes and runs that command. Choose two turns to allow one repair attempt. Check commands can have lasting effects outside the repository.
- **Compare** sends the same prompt to two to four distinct provider/model pairs. It requests no ACP writes or terminal access. You can also use **Paste responses** and analyze each reply locally. Choose one version per file in Patch Arena.

## Review against your files

Click **Review 3 files** in the example. Green and red now show changes against the original snapshot. A source label tells you which version you picked. **No checks run** means the combination still needs testing.

![Review shows the original random key and the selected event ID. All three files are pending and no checks have run.](docs/assets/review.png)

On desktop, **Apply file** writes immediately. **Revert file** restores the snapshot for that file. A batch stops on error and leaves earlier writes in place. **Finish review** releases the backup and leaves pending files untouched. Commit or back up your work first, and test the combined result. The sample simulates these actions.

With focus on review controls, use `j` / `k` to move between files, `a` to apply, `r` to revert and `d` to toggle split and inline views. You can disable letter shortcuts in Settings.

## rw CLI

Use the same Rust repository tooling from a terminal to inspect context or run a single task with a check.

Look for `rw-<tag>-<target>` on [Releases](https://github.com/Fanzzzd/repo-wizard/releases). Verify the adjacent `.sha256` and the enclosed `SHA256SUMS.txt`.

**Build from source**

```sh
cargo build --manifest-path src-tauri/Cargo.toml --locked --release --no-default-features --bin rw
```

Use `src-tauri/target/release/rw` (`rw.exe` on Windows) or add its directory to `PATH`.

**Offline checks**

```sh
rw doctor --json
rw pack "Where are review snapshots checked?" --repo . --budget 4800
```

**Live run**

Install and authenticate OpenCode. Use a trusted agent and check command. Providers may charge. `--dry-run` requests rollback of tracked edits. Commands still run and may leave lasting effects after temporary writes.

```sh
rw run "Add a regression test for review ordering" --repo . --verify "pnpm test:ui" --max-turns 2 --dry-run
```

See [`rw run --help` and broker modes](docs/BENCHMARKS.md#cli-modes). Use `--terminal-mode` only in a trusted container.

## CLI benchmark

We compared the frozen `rw v13` CLI in `--terminal-mode` with stock Codex on 76 paired tasks using `gpt-6.3-astra` at medium effort, one rollout per arm per task. They solved 62/76 and 60/76 respectively. The `rw` runs used 59.4% fewer total tokens, had 33.4% lower estimated cost at the stated API rates and had 27.0% lower p90 wall time. On the 30 held-out Python repositories with no overlap with development, both solved 22/30. Tokens fell 62.2% and estimated cost fell 34.4% on that subset.

Our scorer returned `TIE_INCONCLUSIVE`. The 95% interval for the all-task median latency ratio extended above the 0.90 ceiling. This author-run evaluation covers the CLI only. [Results, uncertainty and sensitivity checks](docs/BENCHMARKS.md).

## Development

Tauri v2, Rust, TypeScript, Effect UI and lazy-loaded Monaco code and diff views.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)
