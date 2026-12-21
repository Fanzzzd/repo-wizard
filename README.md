<p align="center">
  <img src="docs/assets/banner.png" alt="Repo Wizard. A new kind of coding harness. Describe the change. It reads your code, makes the edit and runs your check. You accept or undo. Desktop app, terminal UI and CLI. The desktop window shows a recorded run of the bundled sample. The terminal window in front shows rw tui on the same sample.">
</p>

<p align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases">Desktop releases</a> ·
  <a href="#try-the-sample">Try the sample</a> ·
  <a href="#rw-tui">rw tui</a> ·
  <a href="#rw-cli">rw CLI</a> ·
  <a href="docs/README.zh-CN.md">简体中文</a>
</p>

# Repo Wizard

Repo Wizard is a harness for coding agents. You describe a change in plain words. The harness picks the files the agent needs, the agent makes the edit, and the harness runs your project's own check. You get one result with two buttons: accept or undo. It works with the agents you already have (opencode, Claude, Codex, Gemini, Goose) and runs as a desktop app, a terminal UI (`rw tui`) and a CLI (`rw run`).

A passing check means your check passed. It does not prove the change is right, so the diff is one key away.

[Download Repo Wizard](https://github.com/Fanzzzd/repo-wizard/releases) for macOS, Windows or Linux. These screenshots show this checkout. For features newer than the latest release, [build from source](CONTRIBUTING.md#local-development).

![The task sheet for "10% off orders over $100". Four steps read Read 4 files, Edit 2 files, Check passed and Result Ready. The result card says "Recorded run: the change passed the check" with the buttons Simulate accept, Discard and View diff. The header carries the label Sample · recorded. The left rail lists three tasks in the shop-app project.](docs/assets/workspace.png)

The desktop app showing the bundled sample. This is a recorded run. Nothing executes in the browser sample.

## How a task runs

1. **Describe the change.** Write the goal on the task sheet and press **Run** (`⌘↵`). The line under the goal says what the run will do before it starts.
2. **Read.** The harness picks the files the agent needs and fits them into a token budget, some in full and some as an outline of signatures.
3. **Edit.** Your agent proposes the change over the Agent Client Protocol (ACP).
4. **Check.** The harness tries the change in your folder, runs your check command and puts the files back. With **Try again once if the check fails** on, a failed check goes back to the agent for one more try.
5. **Result.** One card states the outcome. **Accept** writes the change. **Discard** drops it. After Accept, **Undo** puts the written files back exactly as they were and **Done** removes the undo copy.

The card uses a fixed sentence for each outcome. None of them says the change is right.

| The card says | What happened | What you can do |
| --- | --- | --- |
| The change passed your check. | Your check command ran on the change and exited 0. | **Accept**, **Discard**, **View diff** |
| Ready, not checked. | No check ran. None was found, or it was turned off. | **View diff**, **Accept without a check**, **Check now** |
| The check still fails after 2 tries. | The check ran and failed. The first lines of its output are on the card. | **View diff**, **Run again**, **Discard** |
| Files changed since the check. | A file changed after the check, so the verdict no longer covers what is on disk. | **Check again** |
| 2 files written to main. | Accept wrote the files. The undo copy is still there. | **Done**, **Undo**, **Check again** |
| No change was made. | The agent returned no edit. | **Edit goal** |
| The run stopped. | The agent or the harness failed. The reason follows on the same line. | **Run again** |

The green mark appears only on a check that ran here and passed. A change without a check never shows it.

## The desktop app

- **Task sheet.** One task, one sheet: the goal, four steps (Read, Edit, Check, Result) and one result card. There is no chat transcript to scroll through. The caret next to **Run** offers **Ask a question (no edits)** for questions about the code.
- **Change…** One popover holds the agent, the model, the check command, **Run the check** and **Try again once if the check fails**.
- **View diff.** Monaco shows each changed file against your file. Leave with `Esc` or **Back to task**. **Run check** runs your check command and reports its exit code in the **Check** tab. **Accept anyway** appears only when the change is unchecked or its check failed.
- **Files.** The right pane is closed until you open it. For an edit it lists the files **Read by the harness** and the files **Changed**. Click a file to preview it.
- **Terminal.** A docked panel under the task with a **Shell** tab and a **Check** tab. Open it with **Terminal** in the header, `` Ctrl+` `` or `⌘J`. Pressing Enter in the shell, or any file change in the folder, marks a finished check as out of date.
- **Tasks.** The left rail lists the tasks of one project. **+** starts a task in the current folder. The branch icon, **New task in a worktree**, gives a task its own branch and folder. While one task is running or waiting for your decision, a second task in the same folder cannot start. Its sheet names the task that holds the folder and offers **Open that task**. Settle, pin or archive a finished task from its row, and narrow the list with the filter icon.

Use `⌘P` to find a file and `⌘K` for commands. On Windows and Linux, use Ctrl. In the diff view, `j` / `k` move between files, `a` applies a file, `r` reverts it and `d` toggles split and inline. You can turn letter shortcuts off in Settings.

## Try the sample

Use Node 22+ and pnpm 10+ from the repository root.

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

[Open the local sample](http://localhost:1420/?demo=1) while the server runs. The project is `samples/shop-app`, a small cart with one pricing rule. The task **10% off orders over $100** opens on its result. Click **Simulate accept** and then **Simulate undo** to see the next two steps. **View diff** opens the two changed files, where **Simulate apply file** and **Simulate revert file** act on one file at a time.

The header says **Sample · recorded**. The browser replays a run that the real `rw` binary recorded in `samples/shop-app/run.json`. No agent runs, no check runs and no file is written. **Run** and **Check again** say so instead of pretending. The terminal panel opens as an empty frame, because the terminal runs in the desktop app.

## rw tui

The same loop in a terminal. `rw tui` is part of the `rw` binary. One terminal is one session, as in Codex, Claude Code or OpenCode. It works in the folder you start it in, on that folder's branch. For a second session, open another terminal (`rw tui --repo ../other-worktree`). The desktop app is where many tasks and worktrees sit side by side.

![A terminal screen with one column. The top line reads Repo Wizard, shop-app · main, check npm test and SAMPLE · sample-agent. Below it are the goal, the steps Read 4 files, Edit 2 files, Check passed and Ready, and a card that says "The change passed your check" with the keys Enter Accept and u Discard. The bottom line reads Sample project. Prepared change, no AI call.](docs/assets/tui.png)

Rendered from `rw tui --demo` on the bundled sample project. The agent step replays a prepared change. The check (`npm test`) ran for real.

```sh
rw tui --demo
rw tui --repo . --verify "pnpm test:ui"
```

`--demo` copies the sample into a temporary folder and needs Node for its check. Without it, `rw tui` works on your repository with the first local agent it finds, or the one you name with `--agent`.

Type the goal at the `›` prompt and press Enter. On a result, `Enter` accepts and `u` discards. After Accept, `u` undoes and `Enter` finishes. The turn folds into a one-line receipt and the prompt is ready for the next goal. `d` opens the diff and `f` lists the files the harness read and changed. `a` accepts a failed or unchecked change after asking once. `t` opens your shell, `?` lists every key and `q` quits. At the prompt, `/diff`, `/files`, `/check`, `/undo`, `/clear`, `/shell`, `/help` and `/quit` do the same jobs, `Ctrl+J` or `Shift+Enter` adds a line, and `Ctrl+C` twice or `Ctrl+D` quits. `/undo` works until your next run. In an interactive terminal, `rw` alone opens `rw tui`. `rw tui` needs a real terminal. Use `rw run` in scripts.

## Connect a coding agent

Open a repository in the desktop app. Until an agent is connected, the run button reads **Connect** plus the agent name, for example **Connect Claude Code**. Click it to list the agent's models. Under **Change…**, choose **Set up** to add a trusted Agent Client Protocol (ACP) command such as `opencode acp` or to change the default agent.

Choosing or connecting a provider can start its local executable with its operating-system permissions. Providers may receive code and charge for each run. A Git worktree separates files but does not sandbox commands.

The check command runs in your folder with the change applied, and the files are put back afterwards. Use a command you trust. It can have lasting effects outside the repository, and a dev server watching the folder will see the files change and change back.

Commit your work before you accept. **Accept** writes every file or none: if one write fails, the files already written are put back and the card says why. **Done** removes the undo copy.

Manual **Copy & Paste** is off by default and can be enabled under **Settings → Legacy**.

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

The numbers below measure the `rw` CLI in terminal mode. The desktop app and `rw tui` use the one-shot loop and were not benchmarked.

We compared the frozen `rw v13` CLI in `--terminal-mode` with stock Codex on 76 paired tasks using `gpt-6.3-astra` at medium effort, one rollout per arm per task. They solved 62/76 and 60/76 respectively. The `rw` runs used 59.4% fewer total tokens, had 33.4% lower estimated cost at the stated API rates and had 27.0% lower p90 wall time. On the 30 held-out Python repositories with no overlap with development, both solved 22/30. Tokens fell 62.2% and estimated cost fell 34.4% on that subset.

Our scorer returned `TIE_INCONCLUSIVE`. The 95% interval for the all-task median latency ratio extended above the 0.90 ceiling. This author-run evaluation covers the CLI only. [Results, uncertainty and sensitivity checks](docs/BENCHMARKS.md).

## Development

Tauri v2, Rust, TypeScript, Effect UI, lazy-loaded Monaco diff views and a lazy-loaded xterm.js terminal. `rw tui` is built with ratatui.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)
