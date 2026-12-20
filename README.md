<p align="center">
  <img src="docs/assets/banner.png" alt="Repo Wizard. A new kind of coding harness. No chat transcript. Pick the context, compare the patches, check every diff.">
</p>

<p align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases">Desktop releases</a> ·
  <a href="#try-the-workspace">Try the sample</a> ·
  <a href="#rw-cli">rw CLI</a> ·
  <a href="docs/README.zh-CN.md">简体中文</a>
</p>

# Repo Wizard

Repo Wizard is a new kind of harness for coding agents. It has no chat transcript. You choose the files each agent reads, and a run returns patches. Send the same task to two to four local agents, keep A’s implementation and B’s test, then review the combination against a snapshot of your files before you apply it. The same Rust engine packs context and runs single checked tasks headless in the [`rw` CLI](#rw-cli).

[Download Repo Wizard](https://github.com/Fanzzzd/repo-wizard/releases) for macOS, Windows or Linux. These screenshots show this checkout. For features newer than the latest release, [build from source](CONTRIBUTING.md#local-development).

![The center shows Round 1 of the webhook fix, two prepared proposals and src/deliver.js. The right pane lists three selected files by token count. The left rail lists three threads under the outbox project and one settled thread folded away.](docs/assets/workspace.png)

## How a task runs

1. **Pick the context.** Check the files the agent should read. Send each one in **Full** or as an **Outline** of signatures, and see its token cost against the budget.
2. **Run local agents.** Give the task to one agent, or send the same task and context to two to four agents over the Agent Client Protocol (ACP).
3. **Compare the patches.** **Patch Arena** lines the proposals up file by file. Pick one version per file.
4. **Review against a snapshot.** **Review** shows your picks as a diff against the original files. Apply or revert each file, then run your check command.
5. **Or skip the window.** `rw` packs context and runs a single task with a check from a terminal.

## The three panes

- **Center · Workbench** — The task spec and round stay above the code. The line under the run button says what the run will produce or what is still missing. During a run, each agent gets a card with its stage, elapsed time, output and cancel control. Open **Patch Arena** or **Review** in the same space. Use **New round** for a revision and **History** to revisit earlier instructions and outcomes. There’s no chat transcript to scroll through.
- **Right · Files** — Click a filename to preview it in Monaco. Check it to include it in the task, then choose **Full** to send the whole file or **Outline** to send signatures without function bodies. The tree uses 89 file and folder icons. **Selected files** shows each file's mode and token cost against the budget, sorted by estimated tokens or name. **Related files** shows imports, callers and the dependency map. **Files** folds away for split diffs. Click **Files** in the top bar to bring it back.
- **Left · Threads** — Each task is a thread. The project row holds three icons. **+** starts a thread in the current worktree. It has its own draft and file selection, but shares files on disk. For changes that need a separate checkout, click the branch icon, **New worktree thread**. Enter a new branch name and an optional base ref. The filter icon searches threads and narrows the list by status.

Use **Auto-select** to find files from your instructions. **Signals** suggests tasks based on dependencies and available Git history. Under **Attach**, switch on **File tree**, **Git diff** or **Terminal** output for the prompt, and open **Rules** for shared instructions. **Format** sets how the agent returns edits.

Each thread row carries a status dot, its branch and a short note. A running thread shows **Working** where its time would be. **2 diff** flags files to compare. **3 pending** means three changes need a decision in **Review**. Background results and failures appear in bold with an accent dot until you open the thread.

When a thread is **Done**, click the checkmark to fold it into **Settled** at the bottom of the list. Use **···** to pin it, mark it unread or archive it. Settling and archiving keep the checkout. Starting another round brings the thread back into the list. The filter icon also shows only **Working**, **Done**, **Settled** or **Archived** threads. A chip under the project name names the active filter and clears it.

Switching threads restores the task, focused file and patch choices. Finish an active desktop review before switching worktrees. If you delete the last thread in a managed worktree, choose **Keep files on disk** to retain the checkout. **Remove worktree** keeps the branch. **Force remove** discards uncommitted files.

## Try the workspace

Use Node 22+ and pnpm 10+ from the repository root.

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

[Open the local sample](http://localhost:1420/?demo=1) while the server runs. Switch to **Add jitter to 503 backoff** and watch the editor and file selection change. Return to **Retry webhook on 504** and click **Open Patch Arena**. The browser simulates worktrees, apply and revert in memory. Both proposals are prepared examples. No provider calls or Git changes are involved.

### Pick A’s fix and B’s test

Both proposals retry a webhook after a 504. Look at line 6. A uses `event.id`. B generates a UUID once per `deliver()` call. Both reuse the key on an HTTP retry. When the queue delivers the same event again, only A reuses the original key.

![Patch Arena highlights the two keys in yellow. The file tabs show A selected for the sender, B for the test and the shared retry policy included.](docs/assets/compare.png)

The tabs group files as **Different** or **Identical**. Each tab shows which version you picked and its added and removed lines. Choose **Use A** for `deliver.js`, **Use B** for `deliver.test.js`, and **Use shared version** for `retry.js`. B’s test checks that two HTTP attempts use the same key. To cover queue redelivery, call `deliver()` twice with the same event and compare the keys.

### Review against the snapshot

Click **Review 3 files**. Red and green show how your choices change the original files. **Selected · A** identifies the source of this file. **No checks run** means the combination still needs testing. On desktop, **Run check** runs the detected check command in Terminal and reports its exit status. Without a detected command it opens Terminal. A pass counts only for the files applied when it ran. Apply your picks, then run it again.

![Snapshot Review shows the random key replaced by the event ID. Three files are pending and no checks have run.](docs/assets/review.png)

On desktop, commit or back up your work first. **Apply file** writes immediately. **Revert file** restores the snapshot for that file. A batch stops on error and leaves earlier writes in place. **Finish review** releases the backup, keeps applied changes and leaves pending files untouched. Test the combined result.

## Connect a coding agent

Open a repository in the desktop app. Until an agent is connected, the run button reads **Connect** plus the agent name, for example **Connect Claude Code**. Click it to list the agent's models. Choose **Set up** to add a trusted Agent Client Protocol (ACP) command such as `opencode acp` or to change the default agent. Choosing or connecting a provider can start its local executable with its operating-system permissions. Providers may receive code and charge for each run. A Git worktree separates files but does not sandbox commands.

- **Agent** — Choose **Q&A** to ask about code or **Edit** to request a patch. With automatic checks off, **Generate patch** sends your task and selected context. Review opens when a patch arrives.
- **Run & Verify** — Enable **Auto-verify** and set a trusted check command. This mode selects its own context, writes temporary edits and runs the command. Set **Turns** to 2 for one repair attempt after failure. Commands can have lasting effects outside the repository.
- **Compare** — Select two to four distinct provider/model pairs. **Run 2 agents** sends both agents the same task and context. Compare declines ACP file writes and terminal access. Pick one version per file in Patch Arena.

Manual **Copy & Paste** is off by default and can be enabled under **Settings → Legacy**.

### Shortcuts

Drag a divider to resize a pane or double-click to reset it. Use `⌘P` to find a file or `⌘K` for commands. On Windows and Linux, use Ctrl. With focus on review controls, use `j` / `k` to move between files, `a` to apply, `r` to revert and `d` to toggle split and inline views. You can disable letter shortcuts in Settings.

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
