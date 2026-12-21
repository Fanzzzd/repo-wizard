# Repo Wizard launch drafts

Unpublished · [Source](https://github.com/Fanzzzd/repo-wizard) · Apache-2.0

## Positioning

Lead every surface with what Repo Wizard is, then what happens when you use it, then where it runs. Git worktrees are a supporting fact and stay out of headlines.

| | English | 中文 |
| --- | --- | --- |
| Headline | A new kind of coding harness. | 一种新的编程 harness |
| How | Describe the change. It reads your code, makes the edit and runs your check. You accept or undo. | 说出你要改什么。它读代码、动手改、跑检查。满意就收下，不满意就撤销。 |
| Surfaces | Desktop app · Terminal UI · CLI | 桌面应用 · 终端界面 · 命令行 |
| Honesty line | A passing check means your check passed. It does not prove the change is right, so the diff is one key away. | 检查通过只说明你的检查通过了，不代表改动一定正确，所以 diff 一键可看。 |

Two rules for every post. A check result is never described as proof that a change is correct. The benchmark numbers belong to the `rw` CLI in terminal mode and are never cited for the desktop app or `rw tui`.

## GitHub About

A new kind of coding harness. Describe a change. Repo Wizard reads your repo, has your agent make the edit, runs your check, and lets you accept or undo. Desktop app, terminal UI and CLI.

**Topics**

`developer-tools`, `coding-agents`, `agent-harness`, `code-review`, `agent-client-protocol`, `tui`, `diff`, `git-worktree`, `rust`, `tauri`, `cli`

## Show HN

**Show HN: Repo Wizard, a coding harness that runs your check before you accept an edit**

Repo Wizard is a harness for coding agents. I describe a change in plain words. The harness picks the files the agent needs, the agent makes the edit, and the harness runs my project's own check. I get one result with two buttons: accept or undo.

It drives the agents I already have (opencode, Claude, Codex, Gemini, Goose) over ACP, and it runs as a desktop app, a terminal UI (`rw tui`) and a CLI (`rw run`).

The result is one fixed sentence. "The change passed your check" appears only when the check ran on the change and exited 0. With no check it says "Ready, not checked." When a file changes after the check it says so and offers to check again. A passing check means my check passed. It does not prove the change is right, so the diff is one key away.

The check runs with the change written into the working folder, and the files are put back afterwards. Accept writes every file or none, and Undo restores the exact bytes.

Try it without an API key. `rw tui --demo` copies a small sample project to a temp folder, replays a prepared agent reply and runs the sample's real `npm test`. In the browser, `pnpm install` and `pnpm web:dev --open "?demo=1"` show the desktop UI on a recorded run of the same sample. That page is labelled as a recording and runs nothing.

Use trusted commands. Agents keep their OS permissions, providers may receive code and charge for each run, and a check command can have lasting effects.

What would you want on the result card before you press Accept?

https://github.com/Fanzzzd/repo-wizard

## X

**Post** · [English card](assets/social-preview.png)

Repo Wizard is a new kind of coding harness. Describe the change. It reads your code, makes the edit and runs your check. You accept or undo. Desktop app, terminal UI and CLI. Try `rw tui --demo` without an API key. https://github.com/Fanzzzd/repo-wizard

**Reply** · [Terminal UI](assets/tui.png)

This frame comes from `rw tui --demo` on the bundled sample. The agent step replays a prepared change. The check, `npm test`, ran for real. "The change passed your check" is shown only for a check that ran and exited 0.

**Reply** · [Desktop app](assets/workspace.png)

The desktop app on the same sample. This one is a recorded run, and the header says so. A passing check means your check passed. It does not prove the change is right, so View diff is one click away.

**Separate CLI post**

Our CLI-only study paired frozen rw v13 with stock Codex on 76 tasks using gpt-6.3-astra medium, one rollout per arm. Solved 62/76 vs 60/76. Verdict TIE_INCONCLUSIVE. The median latency interval crossed the 0.90 ceiling. The desktop app and rw tui were not benchmarked.

https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

## GitHub release

**Repo Wizard [tag] · A new kind of coding harness**

Describe the change. It reads your code, makes the edit and runs your check. You accept or undo.

- **Task sheet.** One task, one sheet: the goal, four steps (Read, Edit, Check, Result) and one result card with **Accept** and **Discard**, then **Undo** and **Done**. The card uses a fixed sentence per outcome. The green mark needs a check that ran and passed.
- **Diff.** **View diff** opens each changed file against yours. **Run check** runs your check command and reports the exit code. **Accept anyway** appears only for an unchecked or failed change.
- **Terminal.** A docked panel with a **Shell** tab and a **Check** tab. Pressing Enter in the shell, or a file change in the folder, marks a finished check as out of date.
- **`rw tui`.** The same loop in a terminal, in the `rw` binary. One terminal is one session, as in Codex, Claude Code or OpenCode. `rw tui --demo` runs the bundled sample with a prepared agent reply and a real check.
- **Tasks (desktop app).** One project row above the task list. **+** starts a task in the current folder. **New task in a worktree** gives a task its own branch and folder. Removing a managed worktree keeps its branch. Force removal discards uncommitted files.

Removed in this release: Patch Arena and the side-by-side comparison of two to four agents. Saved comparison tasks open as single tasks.

Manual **Copy & Paste** is off by default and can be enabled under **Settings → Legacy**.

Use trusted executables. Local programs keep their OS permissions. Providers can receive code and bill for each run. The check command runs in your folder with the change written in, and the files are put back afterwards. Commands can have lasting effects.

Commit your work before you accept. **Accept** writes every file or none. **Undo** puts the written files back exactly as they were. **Done** removes the undo copy. A passing check means your check passed. It does not prove the change is right.

The desktop launcher `repowizard` opens a folder. Download the separate `rw` archive for `rw tui` and headless tasks. Check the archive against the adjacent `.sha256` and extracted files against the enclosed `SHA256SUMS.txt`.

Windows desktop builds require WebView2. See [platform prerequisites](../CONTRIBUTING.md#prerequisites). The [historical CLI evaluation](BENCHMARKS.md) covers the frozen v13 solver in terminal mode. The desktop app and `rw tui` use the one-shot loop and were not benchmarked. This release has no new benchmark results.

## V2EX · 分享创造

**Repo Wizard，一种新的编程 harness：说要改什么，它读代码、动手改、跑检查**

Repo Wizard 是给编程 agent 用的 harness。我用大白话说要改什么，harness 挑出 agent 需要读的文件，agent 动手改，harness 再跑一遍项目自己的检查。最后只有一个结果和两个按钮：收下，或者撤销。

它直接用我已有的 agent（opencode、Claude、Codex、Gemini、Goose），有桌面应用、终端界面（`rw tui`）和命令行（`rw run`）三种用法。

结果是一句固定的话。只有检查真的在这份改动上跑过、退出码为 0，才会显示"The change passed your check"。没跑检查就写"Ready, not checked"。检查之后文件又变了，它会直接说，并让你重新检查。检查通过只说明我的检查通过了，不代表改动一定正确，所以 diff 一键可看。

不用模型账号就能试。`rw tui --demo` 会把一个小示例项目复制到临时目录，回放一份准备好的 agent 回复，再真实地跑一遍示例里的 `npm test`。浏览器里运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"`，能看到桌面界面在同一个示例上的一次录制运行，页面标明了这是录制，不会执行任何东西。

请使用可信的程序和检查命令。agent 仍拥有系统权限，服务商可能收到代码并按次收费，检查命令可能在仓库外留下影响。

https://github.com/Fanzzzd/repo-wizard

## 小红书

**一种新的编程 harness：我说要改什么，它改完跑完检查再问我收不收**

Repo Wizard 是一种新的编程 harness。说出你要改什么。它读代码、动手改、跑检查。满意就收下，不满意就撤销。

桌面界面那张图里，我写了一句"超过 100 美元的订单打九折"，它读了 4 个文件，改了 2 个，跑了一遍 `npm test`，然后给我一张卡片：收下，或者丢弃。

终端那张图是同一件事，命令是 `rw tui --demo`。这一张里的检查是真实执行的，agent 那一步回放的是准备好的改动。

检查通过只说明检查通过了，不代表改得对，所以我还是会点开 diff 看一眼。图里是内置示例，桌面那张是录制的运行。

## 微信 / 公众号

**Repo Wizard：一种新的编程 harness**

说出你要改什么。它读代码、动手改、跑检查。满意就收下，不满意就撤销。

让编程 agent 改代码，最后往往是一长串聊天记录和一句"已完成"。改了哪些文件，测试跑没跑，跑的是不是这一版改动，都得自己翻。Repo Wizard 把这件事收成一页。

过程只有四步：Read、Edit、Check、Result。harness 先挑出 agent 需要读的文件，agent 给出改动，harness 把改动临时写进目录、跑你项目自己的检查命令，再把文件放回原样。结果卡片上是一句固定的话。检查真的跑过并且通过，才会写"The change passed your check"。没跑检查，写的是"Ready, not checked"。检查之后文件又变了，原来的结论会作废，需要重新检查。

检查通过只说明你的检查通过了，不代表改动一定正确，所以 diff 一键可看。收下之后还能撤销，文件会原样放回。

它直接用你已有的 agent（opencode、Claude、Codex、Gemini、Goose），有桌面应用、终端界面（`rw tui`）和命令行（`rw run`）三种用法。两个任务要改同一批文件时，可以给其中一个新建独立的 Git 工作树。请使用可信的程序和检查命令，服务商可能收到代码，也可能按次收费。收下之前请先提交代码。

想先看看效果，可以运行 `rw tui --demo`。它在临时目录里跑内置示例，agent 这一步回放准备好的改动，检查是真实执行的。在仓库根目录运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"`，可以在浏览器里看桌面界面的录制示例。

https://github.com/Fanzzzd/repo-wizard

### 朋友圈

Repo Wizard，一种新的编程 harness。说出你要改什么。它读代码、动手改、跑检查。满意就收下，不满意就撤销。检查通过不等于改对了，所以 diff 一键可看。终端里跑 `rw tui --demo` 就能试。

## Maintainer checklist

- Build the release binary first: `cargo build --manifest-path src-tauri/Cargo.toml --locked --release --no-default-features --bin rw`. After `pnpm install`, run `uv run scripts/render_oss_assets.py` on macOS with Chrome and PingFang SC. It builds the web app, captures the sample at 2× in a disposable browser profile and renders the terminal frames from `rw tui --demo --snapshot-json`. It refuses a debug binary, refuses a binary older than `src-tauri/Cargo.toml`, `Cargo.lock` or any file under `src-tauri/src`, and stops when any gate fails. The window frames, backdrop and hero type are presentation artwork. The [CLI figure](assets/benchmark-v13.svg) is checked separately.
- Inspect the [banner](assets/banner.png) at native resolution and at 320 px. It should read as "a new kind of coding harness" before anything else, with two windows: the desktop app on the recorded sample and, in front, `rw tui`. The terminal must cover only the empty lower right of the result card. The script measures this on the banner and on both cards: the terminal may not touch any word, step, fact or button of the desktop window. The desktop header must show **Sample · recorded** and the terminal must show **SAMPLE**. The terminal frame has one column and no task list.
- Inspect the [task sheet](assets/workspace.png), the [diff](assets/diff.png) and the [terminal UI](assets/tui.png). The task sheet shows Read 4 files, Edit 2 files, Check passed and the card "Recorded run: the change passed the check." with a neutral icon. The diff header reads "Diff · 2 files · +6 -1" and its footer button reads **Simulate apply file**. The terminal frame shows the same counts and "The change passed your check." These numbers come from `samples/shop-app/run.json`, and the script fails when the binary and the recording disagree.
- The default QA directory is `/tmp/rw-v2-qa/`. It holds the 320 px thumbnails, the Draft, Applied, dark and narrow views, and `provenance.json` with the binary's sha256, build time, `rw --version` and the recorded run facts. Use `RW_CAPTURE_DIR` to choose a different output directory. Run `uv run scripts/check_layout.py` for the 1200 × 800 and 390 × 844 viewport checks.
- Use the [English card](assets/social-preview.png) for GitHub and X. For 小红书 and 朋友圈, start with the [square card](assets/social-preview-zh-square.png), then show the task sheet and the terminal UI. Both cards show the whole desktop window with the terminal over its empty space. The desktop text is small there (scale 0.29 and 0.40 against 0.72 on the banner), so use the banner where the result card must be readable.
- Replace `[tag]`, use absolute links in published release notes, and verify downloads, checksums and platform requirements for that build. Keep the [benchmark report](BENCHMARKS.md) separate from product claims.
