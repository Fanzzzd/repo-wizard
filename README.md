<p align="center">
  <img src="docs/assets/banner.png" alt="Repo Wizard. Desktop replays three recorded shop-app edits in memory. rw tui runs the three scripted edits with real npm test checks in fresh copies.">
</p>

<p align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases">Desktop releases</a> ·
  <a href="#try-the-sample">Try the sample</a> ·
  <a href="#rw-tui">rw tui</a> ·
  <a href="#rw-cli">rw CLI</a> ·
  <a href="docs/README.zh-CN.md">简体中文</a>
</p>

# Repo Wizard

**A new kind of coding harness.** Your agent edits a private copy of your folder. Your check runs in a second, fresh copy. Your folder changes only when you accept. The verdict comes only from what the check did.

You describe a change in plain words. Repo Wizard copies your folder, starts your agent in that copy with the agent's own tools, captures the change, and runs your check command on the change in another copy that no agent touched. The current sheet gives a fixed verdict based on the exit code, parsed check output, diff and folder fingerprint. Agent text never affects it. **Accept** writes the change, every file or none. **Undo write** restores the exact previous bytes. The same engine runs in the desktop app, the terminal UI (`rw tui`) and the CLI (`rw run`).

A passed check means your check passed. It is not proof that the change is correct, so the diff is one key away. A trial copy is not a sandbox: the agent, the setup command and the check run with your OS permissions and can affect things outside the folder, and Undo cannot reverse those effects. See [Trust and limits](#trust-and-limits).

[Download Repo Wizard](https://github.com/Fanzzzd/repo-wizard/releases). Repo Wizard 2.0 supports **macOS and Linux**. Windows stays on **1.16.3** because checks require a Unix shell.

These screenshots show this checkout. For features newer than the latest release, [build from source](CONTRIBUTING.md#local-development).

![Desktop in-memory replay. The step ladder shows the discount, its cap and the gift card exception. Nine tests passed, four files await Accept and two changed in the last step.](docs/assets/workspace.png)

The desktop sample replays the three recorded steps in memory. The check results came from `rw`. The browser runs no agent or check and writes no files.

## How a task runs

1. **Describe the change.** Write the goal on the task sheet. Before anything runs, the sheet states the agent, the check command, the number of tries and, when you set one, the setup command. They are fixed before the agent starts, and neither the agent nor the change can replace them. Press **Run** (`⌘↵`).
2. **Copy.** The harness makes a private copy of your folder as it is now: the current commit plus staged, unstaged and untracked files that Git does not ignore. Ignored dependency directories that a check usually needs (`node_modules`, `.venv`, `target` and similar) are cloned into the copy, copy-on-write where the filesystem supports it. Copies live outside your folder, under `~/.repo-wizard/state`, in a directory with mode 0700.
3. **Agent.** Your agent runs in that copy over the Agent Client Protocol (ACP). It never starts in your folder.
4. **Check.** The harness captures the change and applies it to a second, fresh copy that no agent process used. The setup command runs there first when you set one, then your check. With **Try again once if the check fails** on, a failed check goes back to the agent for one more try.
5. **Review.** Read the verdict, then inspect the files or type another instruction. **Accept** writes the current change to your folder. **Undo write** restores the previous bytes and modes.

From Run until Accept, Repo Wizard writes nothing in your folder. If the folder changes during or after the run, whoever changed it, the result becomes `stale` and names the paths.

### Verdict table

Every result is one of these 12 states. The desktop app, `rw tui` and `rw run` use the same id and the same sentence. Only `passed` shows the green mark.

| Id | The card says | When | Green | What you can do |
| --- | --- | --- | --- | --- |
| `passed` | The check passed in a fresh copy. | The check ran in the fresh copy on exactly this change and exited 0. The change edits no protected path and your folder did not change. A detected test command must report at least one executed test. A command you typed passes by its exit code, unless its output is a recognized zero-test summary. | yes | **Accept N files**, **View diff** |
| `passed_protected` | The check passed with protected edits to `<paths>`. | As `passed`, but the change edits test files or check configuration that already existed. The card lists them. | no | **View diff**, **Accept anyway** |
| `no_tests_ran` | The check finished without running any tests. | The check exited 0 and a recognized summary reports 0 executed tests. Skipped, deselected and filtered tests count as 0. | no | **View diff**, **Accept anyway** |
| `non_test_check` | The `<class>` finished without confirming any tests ran. | A detected command exited 0, but it is a type check, build, lint or syntax check, or its output has no recognizable test summary. `<class>` is the evidence class. | no | **View diff**, **Accept anyway** |
| `not_checked` | No check ran. | No check was found, or the check was turned off. | no | **View diff**, **Accept anyway** |
| `check_failed` | The check failed. | The check exited non-zero after the pinned number of tries. The first lines of its output are on the card. | no | **View diff**, **Accept anyway** |
| `check_not_run` | The check could not run. `<reason>` | The check or setup command was not found, was not executable, timed out, or the setup command failed. | no | **View diff**, **Accept anyway** |
| `stale` | The folder changed. Review `<paths>` and run again. | Your folder no longer matches the state the verdict was computed on. Accept is off and says why. | no | **Run again** |
| `no_change` | The agent made no changes. | The agent finished without changing a file. | no | **Run** |
| `run_stopped` | Run stopped. `<reason>` | The agent or the harness failed, timed out or was cancelled. | no | **Run again** |
| `refused` | Cannot import this change. `<reason>` | The change holds an entry the harness will not import. Accept is off and says why. See [Trust and limits](#trust-and-limits). | no | **Run** |
| `applied` | Applied `<n>` files. Undo is available. | Accept wrote the files and the undo copy exists. After accepting only some files the sentence is "Applied `<n>` files without checking this subset. Undo is available." | as before | **View written files**, **Undo write** |

`applied` keeps the mark of the verdict it came from. A subset of a change was never checked as a subset, so it never shows the green mark.

## The desktop app

- **Start.** With no folder open, the window offers **Open repository** and the recent repositories.
- **Step ladder.** Each numbered row shows your instruction, the recorded verdict and the line counts relative to its parent. On a narrow screen expand the current row, such as **Step 3 of 3**. The folder line separates earlier writes from pending work. **Back one** (`⌘[`) moves to the parent and stops at that line. **Redo** restores the step until you fork. Neither runs the agent or changes files.
- **History.** **View** opens a read-only snapshot. **Continue from here** selects a usable step on the same folder base. Sending another instruction creates a branch. Only its parent chain supplies files and instructions. **Retry differently** starts from the original parent. Older branches stay in History until you choose **⋯ → Discard pending** or delete the task. Discard removes all unwritten branches after confirmation. Steps across a write or undo boundary are read-only.
- **Current sheet.** **Check** quotes the receipt. Expand **Check output** or **Receipt** for details. **Changed** uses the stored file operations and lists which steps touched each path. The marks `+`, `~` and `-` mean added, modified and deleted since the parent. **Requested** shows the instructions and amendments in order, including the count omitted from the 16 KiB brief. **Agent says** holds unverified agent output, separate from the verdict.
- **Prompt.** Type the next instruction at any time, including after Accept. `Enter` inserts a newline. `⌘Enter` sends text and never writes files. A draft disables every Accept action, including single-file writes, until sent or cleared. During a run, **Stop and retry** ends the attempt, waits for cleanup and starts over from the clean parent with your amendment. Another attempt may incur charges. **Stop** or `Esc` cancels. Use **⋯ → Ask a question (no check)** for a single answer without a check.
- **Settings** One popover holds the agent, the model, the check command, the optional setup command, **Run the check**, **Try again once if the check fails** and **Ask me before the agent uses a tool**. A check command you type is judged by its exit code unless a recognized summary reports zero executed tests. Set **Agent timeout (s)** and **Check timeout (s)** per task in whole seconds from 1 to 86,400. Defaults are 900 seconds per agent attempt and 600 seconds each for setup and check. The plan shows custom limits and **Receipt** records both. The settings are fixed while a task is working.
- **Trust prompt.** The first connection or run in a folder asks **Run an agent in this folder?** and states the limits in [Trust and limits](#trust-and-limits). It names the folder and the commands. You are asked once per folder. **Not now** starts nothing.
- **Tool requests.** With **Ask me before the agent uses a tool** on, the sheet shows each request with **Allow once** and **Deny**. A request that names a path outside the trial copy is denied without asking.
- **View diff.** Click a path to open Monaco. **Whole change** compares the folder at run time with the selected step. **This step** compares its parent with that step, including paths it restored. The first step after a write starts at the updated folder. **Changes** selects a file, **Details** shows its hashes and mode, and `Esc` returns with your draft and focus intact.
- **Writing.** Only the current **Whole change** can be accepted. **Accept anyway** and **Accept only this file** require confirmation. A subset loses the green mark and its full proposal becomes read-only. After either write, type directly to continue from the files actually written. Only a full write carries earlier requests forward as accepted context. **Undo write** applies to the latest write only. Return to the folder line first and confirm. External edits can make the result stale or prevent undo.
- **Run check again** in **⋯** checks the current proposal in a fresh copy without adding a step. A stopped attempt leaves the parent available. **Run again** on stale work starts from the current folder.
- **Files.** The right pane is closed until you open it. After a run it lists the changed files. For the legacy prompt copy it is the file picker.
- **Terminal.** A docked panel under the task with a **Shell** tab and a **Check** tab that holds the check output. Open it with **Terminal** in the header, `` Ctrl+` `` or `⌘J`. `Shift+Esc` moves focus out of the shell. Shell sessions end with the window.
- **Tasks.** The left rail lists the tasks of one project. **+** starts a task in the current folder. **New task in a worktree** gives a task its own branch and folder. One folder runs one trial at a time. While the desktop app runs, accepts or undoes a trial in a folder, while `rw run` works there, or while an `rw tui` session is open there, a second run in that folder is refused and names the holder. Closing a window stops the run it started, and quitting waits a few seconds for running trials to stop, so the folder is released and nothing stays recorded as running. Settle, pin, archive, rename or delete a task from its row, and narrow the list with the filter icon.
- **Commands and settings.** `⌘K` opens the command palette: tasks, files, goal templates, agents, models and themes. `⌘P` finds a file and `⌘O` opens a repository. The **More** menu holds **Settings**, **Task history** (steps, branches and earlier goals) and **Dark mode**. Settings cover the theme, sounds, the review letter shortcuts, the desktop launcher and the legacy prompt options.

On Linux, use Ctrl for `⌘`. In the diff view, `j` / `k` move between files and `d` toggles split and inline. Letters never write to your folder. You can turn the letter shortcuts off in Settings.
![Desktop in-memory replay of step 3. Monaco compares the folder with step 3. This step switches to step 2 versus step 3.](docs/assets/diff.png)

The in-memory desktop replay shows four files in **Whole change** and two in **This step**. Neither view runs a check.


## Try the sample

Use Node 22+ and pnpm 10+ from the repository root.

```sh
pnpm install
pnpm web:dev --open "?demo=1&state=steps3"
```

[Open the three-step replay](http://localhost:1420/?demo=1&state=steps3). Try **Back one**, **Redo**, both diff scopes, **Accept 4 files** and **Undo write**. The desktop sample reads `samples/shop-app/demo_task.json`. Its buttons act in memory. Other instructions need a real agent in the desktop app.

To replay from the start, open `?demo=1&state=draft` or run `rw tui --demo`. Submit the prefilled first instruction, then enter the next two exactly.

1. `Give customers 10% off when their order is over $100.`
2. `Now also cap discount at $50.`
3. `Actually keep the old behavior for gift cards.`

## rw tui

The same engine in a terminal. `rw tui` is part of the `rw` binary. One terminal is one session, in the folder you start it in, on that folder's branch. For a second session, open another terminal in another folder (`rw tui --repo ../other-worktree`).

![rw tui --demo after three scripted edits with real npm test checks. Nine tests passed. Four files are pending. The last step changed two files.](docs/assets/tui.png)

The terminal demo runs scripted edits in a temporary project with a real `npm test` in a fresh copy at each step. The checks ran 5, 7 and 9 tests. To capture that frame, run `rw tui --demo --color truecolor --snapshot-json 100x28 --until steps3`.

```sh
rw tui --demo
rw tui --new
rw tui --repo . --verify "pnpm test:ui"
```

`--demo` copies the sample into a temporary folder and needs Node for its check. Without it, `rw tui` works on your folder with the first installed agent it finds, skipping agents that launch through `npx`, or with the one you name with `--agent`. It takes the same `--verify`, `--no-verify`, `--setup`, `--agent-timeout`, `--check-timeout` and `--trust` flags as `rw run`, and tries a failed check twice by default (`--max-tries 1|2`).

`rw tui` resumes the last task in this folder. `rw tui --new`, `--goal` or `--goal-file` starts another. The prompt stays live. Printable keys including `q`, `t` and `?` enter text. Enter commands as single lines. A pasted command cannot run. Unknown commands keep their text.

| Key or command | Action |
| --- | --- |
| `Enter`, `Ctrl+J`, `Shift+Enter` | Send text or stop and retry from the clean parent. Empty Enter does nothing. Ctrl+J and Shift+Enter insert a newline. |
| `↑` / `↓`, `Tab`, `Esc` | With an empty prompt, preview steps. Tab completes a command or opens the diff. Esc returns or stops a run. |
| `/history`, `/use N`, `/back`, `/redo`, `/retry` | Inspect branches, select a usable step, move back or forward, or retry the instruction. |
| `/diff`, `/diff step`, `/latest` | Whole change or This step. In the diff, switch files with `←` / `→`, scope with `Tab`, scroll with arrows or `PgUp` / `PgDn`, and return with `Esc`. |
| `/files`, `/output`, `/check` | List files, read recorded output or run the check again in a fresh copy. |
| `/accept`, `/accept anyway` | Request a write. Use the second for a non-green proposal. Clear the draft and return to the current step before requesting a write. |
| `/undo`, `/undo-write`, `/clear` | Undo the latest write at the folder line, or clear pending steps and branches. Clear keeps undo backups. |
| `Ctrl+P`, `y`, `n` | Review a tool request. Only a fresh `y` confirms a prompt. `n`, `Esc` and `Enter` cancel. Pasted and repeated keys cannot confirm. |
| `/shell`, `/help`, `//` | Open a shell in the real folder, list commands or start an instruction with a slash. |
| `Ctrl+U`, `Ctrl+C`, `Ctrl+D`, `/quit`, `/exit` | Clear the draft. Ctrl+C stops or clears, twice quits. The last three quit. |

The minimum size is 60 x 16. Smaller terminals display "Resize to at least 60 x 16."

Set `NO_COLOR=1` or pass `--color never` to turn off colour. Use `--ascii` to replace box-drawing characters and symbols with ASCII. For both, run `rw tui --ascii --color never`.

In an interactive terminal, `rw` alone opens `rw tui`. `rw tui` needs a real terminal. Use `rw run` in scripts. If the terminal goes away during a session, `rw tui` stops the agent and the check, removes the trial copies, records `run_stopped`, releases the folder and exits with 129.

## Connect a coding agent

Open a repository in the desktop app. Until an agent is connected, the run button reads **Connect** plus the agent name, for example **Connect OpenCode ACP**. Acknowledge the trust prompt before the first connection. Connect starts the agent in an empty private directory to list its models. Under **Settings**, choose **Set up** to add any Agent Client Protocol (ACP) command, such as `opencode acp`, or to change the default agent.

Repo Wizard looks for these ACP launch commands on your machine: OpenCode, Claude Agent, Codex, Gemini CLI and Goose. `rw doctor` lists which ones it found. Each agent is a separate program. The automated tests of this repository drive the engine with a stub ACP agent and do not run these products.

Discovery only looks for executables. After you acknowledge folder trust, **Connect** starts the agent in an empty private directory to list models. Connecting and running use your OS permissions. The agent uses its own tools. Its provider may receive code and may charge for each run.

Manual **Legacy prompt copy** is off by default and can be enabled under **Settings → Legacy**. It copies a prompt to the clipboard for a chat window. Nothing runs and nothing is checked.

## rw CLI

`rw run` runs one task through the same engine and exits with a code per outcome.

Look for `rw-<tag>-<target>` on [Releases](https://github.com/Fanzzzd/repo-wizard/releases). Verify the adjacent `.sha256` and the enclosed `SHA256SUMS.txt`.

**Build from source**

```sh
cargo build --manifest-path src-tauri/Cargo.toml --locked --release --no-default-features --bin rw
```

Use `src-tauri/target/release/rw` or add its directory to `PATH`.

**Offline checks**

```sh
rw doctor --json
rw pack "Where are review snapshots checked?" --repo . --budget 4800
```

`rw doctor` is read-only: the `rw` version, Git, the repository status and the ACP agents found. `rw pack` prints the files it would pick for a prompt. It is an inspection tool and plays no part in a trial.

**Run a task**

```sh
rw run "Add a regression test for cart totals" --repo . --verify "npm test" --trust
rw run "Add a regression test for cart totals" --repo . --verify "npm test" --apply
rw undo --repo .
```

| Flag | What it does |
| --- | --- |
| `--agent NAME\|PATH`, `--model ID` | Choose the agent and its model. The default agent is `opencode`. A path runs a local ACP executable. |
| `--verify CMD` | Pin the check command. Without it the harness detects one. `--no-verify` turns the check off and the result is `not_checked`. |
| `--setup CMD` | Run setup in the fresh copy before each check. Requires a detected check or `--verify CMD`. After you apply the change, run it yourself in your folder. |
| `--max-tries N` | Tries for a failing check. The default is 1. |
| `--agent-timeout S`, `--check-timeout S` | The defaults are 900 seconds for the agent and 600 seconds per setup or check. An agent timeout gives `run_stopped`. A check or setup timeout gives `check_not_run`. |
| `--trust` | Record the trust acknowledgment for this folder. Without a recorded acknowledgment `rw run` starts no agent and exits 14. |
| `--json` | Print the receipt as JSON on stdout. Diagnostics go to stderr. |
| `--apply` | Write the change when the result is `passed`. Without it `rw run` writes nothing to your folder. |
| `--apply-anyway` | Also write a change whose result is not green. |

`rw undo [--repo DIR] [--trial ID]` restores the most recent applied trial, or the one you name. A file larger than 10 MiB is not imported.

| Exit code | Outcome |
| --- | --- |
| 0 | `passed` |
| 2 | Usage error |
| 10 | `check_failed` |
| 11 | A change was produced without a green result |
| 12 | `no_change` |
| 13 | `stale` or `refused` |
| 14 | The folder lock or the trust acknowledgment was refused |
| 15 | `run_stopped` |
| 130 | SIGINT |

Every result has a JSON receipt: the run id, the verdict id and sentence, the base commit and fingerprint, `diff_sha256`, each file operation with `before_sha256` and `after_sha256`, the check command and its source (`pinned`, `detected` or `none`), the evidence class, the exit code, the tests run, the setup command, the protected edits, the tries, the agent id, `env`, the timestamps and the `rw` version. If applying fails, `apply_status` is `refused`, `apply_error` gives the reason, and `applied` and `green` are false. The receipt keeps the check evidence. `rw run --apply` cannot ask again, so a failed write ends the run: the verdict becomes `refused`, the exit code is 13, and `prior_verdict` holds the result the check gave. The desktop app and `rw tui` keep the result and state the reason, so you can fix the cause and Accept again. Receipts and undo copies are stored under `~/.repo-wizard/state`. Set `RW_STATE_DIR` to move them. The directory must be outside the folder.

`rw run --responses-url` and the flags that go with it (`--hybrid`, `--terminal-mode`, `--dry-run`, `--max-turns`) are benchmark modes for trusted containers. They use a different loop, described in [`rw run` modes](docs/BENCHMARKS.md#cli-modes). A flag that does not belong to the selected mode is rejected with exit 2.

## How the check is chosen

When you pin no command, the harness takes the first row that matches your folder.

| Order | Marker in the folder | Command | Evidence class |
| --- | --- | --- | --- |
| 1 | `Cargo.toml` | `cargo test` | tests |
| 2 | `src-tauri/Cargo.toml` | `cargo test --manifest-path src-tauri/Cargo.toml` | tests |
| 3 | `package.json` with a `test` script and `pnpm-lock.yaml` | `pnpm test` | tests |
| 4 | the same with `yarn.lock` | `yarn test` | tests |
| 5 | the same with `bun.lock` or `bun.lockb` | `bun run test` | tests |
| 6 | the same with any other lockfile or none | `npm test` | tests |
| 7 | `pytest.ini`, `[tool.pytest.ini_options]` in `pyproject.toml`, or `tests/test_*.py` with top-level `def test_` functions | `.venv/bin/python -m pytest` when `.venv` exists, `uv run pytest` when `uv.lock` exists, otherwise `python3 -m pytest` | tests |
| 8 | `tests/test_*.py` that uses `unittest.TestCase` | `python3 -m unittest discover -s tests` | tests |
| 9 | `go.mod` | `go test ./...` | tests |
| 10 | `gradlew` with `build.gradle` or `build.gradle.kts` | `./gradlew test` | tests |
| 11 | `pom.xml` | `mvn -q test` | tests |
| 12 | `Makefile` with a `test:` target | `make test` | tests |
| 13 | `tsconfig.json` | `npx tsc --noEmit` | type check |
| 14 | none of the above | no command, `not_checked` | none |

The npm placeholder script (`echo "Error: no test specified" && exit 1`) counts as no test script.

A detected test command is green only when its output shows a summary the harness can read with at least one executed test. It reads the summaries of unittest, pytest, cargo, go, node's test runner, jest, vitest, mocha and maven. Output it cannot read gives `non_test_check`. A command you type has the evidence class "exit code only" unless its output carries one of those summaries.

Protected paths are test files and check configuration that existed before the run: `test/`, `tests/`, `__tests__/`, `spec/` and `__snapshots__/` directories, `*.snap`, `test_*.py`, `*_test.py`, `conftest.py`, `*_test.go`, `*_test.rs`, `*.test.{js,jsx,ts,tsx,mjs,cjs}`, `*.spec.{js,jsx,ts,tsx}`, `*Test.java`, `pytest.ini`, `tox.ini`, `jest.config.*`, `vitest.config.*`, `.mocharc.*`, `playwright.config.*`, the `scripts` object of `package.json`, and `Makefile` when the check starts with `make`. A change that modifies, deletes or renames one of them is named on the card and gets `passed_protected` at best. New test files are not protected.

## Trust and limits

- **A check pass is not proof of correctness.** `passed` means your check command exited 0 on this change in a fresh copy, with the conditions in the verdict table. It says nothing about what the check does not cover.
- **A trial copy is not a sandbox.** The copy separates files. It does not confine a process.
- **Commands run with your permissions.** The agent, the setup command and the check run as you, with your OS permissions, your environment and your network. They can read and change things outside the folder.
- **Effects outside the folder are not undone.** Accept and Undo cover the files of the change inside your folder and nothing else.
- **Trust is asked once per folder.** The first connection or run in a folder needs your acknowledgment of the lines above: the trust prompt in the desktop app and `rw tui`, `--trust` for `rw run`. It is recorded in `~/.repo-wizard/state/trust.json`.
- **Tool requests.** An ACP permission request that names a path outside the trial copy is denied. Other requests are allowed, or shown to you when **Ask me before the agent uses a tool** is on. This covers requests the agent chooses to send. It does not stop an agent that acts without asking.
- **What is not imported.** Accept never writes under `.git/`. A symlink that points outside the folder, a special file and a file over 10 MiB give `refused`. A folder with submodules or a nested repository is refused before the agent starts. Changes to files that Git ignores are left out, and the receipt records how many.
- **Accept and Undo.** Accept writes every file or none. If one write fails, the files already written are put back and the card says why. Undo is refused when the folder changed after Accept.
- **One session per folder.** The folder lock lives under `/tmp/repo-wizard-locks-<uid>` on Unix and is released when its process ends, including after a crash. The next start reclaims leftover trial copies.
- **Text from the agent and the check is shown as text.** Escape sequences, control characters and markup in agent output, check output, file names and diffs are displayed inert or dropped. Colour may survive in check output only.

## CLI benchmark

The numbers below measure the frozen `rw v13` CLI in `--terminal-mode`, a benchmark mode for trusted containers. The desktop app, `rw tui` and `rw run` with an ACP agent use the trial engine and were not benchmarked.

We compared the frozen `rw v13` CLI in `--terminal-mode` with stock Codex on 76 paired tasks using `gpt-6.3-astra` at medium effort, one rollout per arm per task. They solved 62/76 and 60/76 respectively. The `rw` runs used 59.4% fewer total tokens, had 33.4% lower estimated cost at the stated API rates and had 27.0% lower p90 wall time. On the 30 held-out Python repositories with no overlap with development, both solved 22/30. Tokens fell 62.2% and estimated cost fell 34.4% on that subset.

Our scorer returned `TIE_INCONCLUSIVE`. The 95% interval for the all-task median latency ratio extended above the 0.90 ceiling. This author-run evaluation covers that CLI mode only. [Results, uncertainty and sensitivity checks](docs/BENCHMARKS.md).

## Development

Tauri v2, Rust, TypeScript, Effect UI, lazy-loaded Monaco diff views and a lazy-loaded xterm.js terminal. `rw tui` is built with ratatui.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)
