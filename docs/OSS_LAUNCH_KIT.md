# Repo Wizard launch drafts

Unpublished · [Source](https://github.com/Fanzzzd/repo-wizard) · Apache-2.0

## Positioning

Lead every surface with the hero, then the limits, then where it runs. Git worktrees are a supporting fact and stay out of headlines.

| | English | 中文 |
| --- | --- | --- |
| Hero | A new kind of coding harness. Your agent edits a private copy of your folder. Your check runs in a second, fresh copy. Your folder changes only when you accept. The verdict comes only from what the check did. | 一种新的编程 harness。agent 在你目录的私有副本里改，检查在另一份全新的副本里跑。你点收下之前，目录不变。结论只看检查实际做了什么。 |
| Limits | A passed check means your check passed. It is not proof that the change is correct. A trial copy is not a sandbox: commands run with your OS permissions, and effects outside the folder are not undone. | 检查通过只说明你的检查通过了，不能当作改动正确的证明。试跑副本不是沙箱：命令以你的系统权限运行，目录之外的影响不会被撤销。 |
| Surfaces | Desktop app · Terminal UI · CLI | 桌面应用 · 终端界面 · 命令行 |

Rules for every post.

- The first sentence of the hero never appears without the rest of the hero in the same paragraph.
- A check result is never described as evidence that a change is correct.
- Repo Wizard is never described as a boundary around the agent. The agent keeps its own tools and your OS permissions.
- The benchmark numbers belong to the frozen `rw v13` CLI in `--terminal-mode` and are never cited for the desktop app, `rw tui` or `rw run` with an ACP agent. No token, cost or speed number exists for those.
- An agent product is named only as a launch command Repo Wizard looks for. No post says a run with that product was recorded.
- Every caption of a sample image says that the agent step is a replay.

## GitHub About

A new kind of coding harness. Your agent edits a private copy of your folder, your check runs in a second fresh copy, your folder changes only when you accept, and the verdict comes only from what the check did. Desktop app, terminal UI and CLI.

**Topics**

`developer-tools`, `coding-agents`, `agent-harness`, `code-review`, `agent-client-protocol`, `tui`, `diff`, `git-worktree`, `rust`, `tauri`, `cli`

## Show HN

**Show HN: Repo Wizard, a harness that checks an agent's change in a fresh copy before it reaches your folder**

Repo Wizard is a harness for coding agents. I describe a change. My agent edits a private copy of my folder with its own tools. The harness captures the change and runs my check command on it in a second, fresh copy that no agent process used. My folder changes only when I accept, and Undo restores the exact bytes.

The result is one of 12 fixed states, computed only from what the harness observed: the exit code, the parsed check output, the diff and the folder fingerprint. Agent text never affects it. Only "The check passed in a fresh copy." gets the green mark. A check that exits 0 says "The check finished without running any tests." when a recognized summary reports zero executed tests. A change that edits existing tests names them and is not green. If the folder changes after the check, the result is stale and Accept is refused.

It drives an agent over ACP and runs as a desktop app, a terminal UI (`rw tui`) and a CLI (`rw run`) on one engine. `rw run` writes nothing by default, has an exit code per outcome class and prints a JSON receipt with `--json`.

The limits. A passed check means my check passed. It is not proof that the change is correct, so the diff is one key away. A trial copy is not a sandbox: the agent, the setup command and the check run with my OS permissions and can affect things outside the folder, and Undo cannot reverse those effects. Providers may receive code and charge for each run.

Try it without an API key. `rw tui --demo` copies a small sample project to a temp folder, replays a scripted agent step and runs the sample's real `npm test` in a fresh copy. In the browser, `pnpm install` and `pnpm web:dev --open "?demo=1"` show the desktop UI on a recorded run of the same sample. That page is labelled "Sample · nothing runs here" and runs nothing.

What would you want on the result card before you press Accept?

https://github.com/Fanzzzd/repo-wizard

## X

**Post** · [English card](assets/social-preview.png)

Repo Wizard is a new kind of coding harness. Your agent edits a private copy of your folder. Your check runs in a second, fresh copy. Your folder changes only when you accept. The verdict comes only from what the check did. Try `rw tui --demo` without an API key. https://github.com/Fanzzzd/repo-wizard

**Reply** · [Terminal UI](assets/tui.png)

This frame comes from `rw tui --demo` on the bundled sample. The agent step replays a scripted change. The check, `npm test`, ran for real in a fresh copy. "The check passed in a fresh copy." appears only for a check that ran on exactly this change and exited 0. A detected test command must also report at least one executed test.

**Reply** · [Desktop app](assets/workspace.png)

The desktop app on the same sample. This one is a recorded run with a replayed agent step, and the header says "Sample · nothing runs here". A passed check means your check passed. It is not proof that the change is correct, so View diff is one click away. A trial copy is not a sandbox.

**Separate CLI post**

Our CLI-only study paired frozen rw v13 in terminal mode with stock Codex on 76 tasks using gpt-6.3-astra medium, one rollout per arm. Solved 62/76 vs 60/76. Verdict TIE_INCONCLUSIVE. The median latency interval crossed the 0.90 ceiling. The desktop app, rw tui and rw run with an ACP agent were not benchmarked.

https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

## GitHub release

**Repo Wizard [tag]**

A new kind of coding harness. Your agent edits a private copy of your folder. Your check runs in a second, fresh copy. Your folder changes only when you accept. The verdict comes only from what the check did.

- **Trial engine.** The desktop app, `rw tui` and `rw run` share one engine. The agent runs in a private copy with its own tools. The check runs in a second, fresh copy that holds your files plus the change. From Run until Accept nothing is written in your folder.
- **Verdict.** Every result is one of 12 states with a fixed sentence. Only `passed` shows the green mark. A successful check gets the zero-test verdict when a recognized summary reports zero executed tests. Non-test checks, changes to existing tests and unchecked changes each have their own state. The [verdict table](../README.md#verdict-table) lists all of them.
- **Accept, Undo, Refine.** **Accept** writes every file or none. **Undo** restores the exact bytes and modes. **Refine** sends a follow-up to the agent on top of the change and checks again. A result is bound to the folder state it was computed on: if the folder changes, the result is `stale` and Accept is refused.
- **Trust prompt.** Discovery only looks for executables. The first connection or run in a folder asks you to acknowledge the limits below. Connect lists models in an empty private directory. `rw run` needs `--trust`.
- **`rw run`.** Review only by default. `--apply` writes a `passed` result, `--apply-anyway` also writes a result that is not green, and `rw undo` restores it. One exit code per outcome class. `--json` prints the receipt.
- **`rw tui`.** The same engine in a terminal, in the `rw` binary. `rw tui --demo` runs the bundled sample with a scripted agent step and a real check.
- **Desktop app.** One task, one sheet, one result card. **View diff** opens each changed file against yours. A docked terminal has a **Shell** tab and a **Check** tab. **New task in a worktree** gives a task its own branch and folder.

Removed in this release: the loop that tried a change inside your folder and put the files back, Patch Arena and the side-by-side comparison of two to four agents, the dependency map and repository signals views, and the EvoKit records dialog. Saved comparison tasks open as single tasks.

Manual **Legacy prompt copy** is off by default and can be enabled under **Settings → Legacy**.

The limits. A passed check means your check passed. It is not proof that the change is correct. A trial copy is not a sandbox. The agent, the setup command and the check run with your OS permissions and can affect things outside the folder. Accept and Undo cover the files of the change inside your folder, and effects outside it are not undone. Providers can receive code and bill for each run.

The desktop launcher `repowizard` opens a folder. Download the separate `rw` archive for `rw tui` and headless tasks. Check the archive against the adjacent `.sha256` and extracted files against the enclosed `SHA256SUMS.txt`.

Windows desktop builds require WebView2. See [platform prerequisites](../CONTRIBUTING.md#prerequisites). The [historical CLI evaluation](BENCHMARKS.md) covers the frozen v13 solver in terminal mode. The desktop app, `rw tui` and `rw run` with an ACP agent use the trial engine and were not benchmarked. This release has no new benchmark results.

## V2EX · 分享创造

**Repo Wizard：agent 在目录副本里改，检查在另一份全新副本里跑，收下之前目录不变**

Repo Wizard 是一种新的编程 harness。agent 在我目录的私有副本里改，检查在另一份全新的副本里跑。我点收下之前，目录不变。结论只看检查实际做了什么。

具体流程是这样。我用大白话说要改什么，agent 带着它自己的工具在副本里动手。harness 取出改动，放到另一份 agent 没碰过的副本里，跑我项目自己的检查命令。我点 Accept，改动才写进目录，Undo 会把文件按原来的字节放回。

结果是 12 种固定状态之一，依据只有 harness 亲眼看到的东西：退出码、解析出的检查输出、diff 和目录指纹。agent 说什么都不影响结论。只有"The check passed in a fresh copy."带绿色标记。检查退出码为 0 且能识别的测试摘要显示实际运行了 0 个测试时，才会写"The check finished without running any tests."。改动动了已有的测试文件，卡片会点名，也不给绿色。检查之后目录又变了，结果作废，Accept 会被拒绝。

它通过 ACP 驱动 agent，有桌面应用、终端界面（`rw tui`）和命令行（`rw run`）三种用法，用的是同一个引擎。`rw run` 默认什么都不写，每类结果有自己的退出码，加 `--json` 打印回执。

几条限制先说清楚。检查通过只说明我的检查通过了，不能当作改动正确的证明，所以 diff 一键可看。试跑副本不是沙箱：agent、setup 命令和检查都以我的系统权限运行，可能影响目录之外的东西，Undo 撤不回这些影响。服务商可能收到代码并按次收费。

不用模型账号就能试。`rw tui --demo` 会把一个小示例项目复制到临时目录，按脚本回放 agent 这一步，再在全新副本里真实地跑一遍示例的 `npm test`。浏览器里运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"`，能看到桌面界面在同一个示例上的一次录制运行，页面标着"Sample · nothing runs here"，不会执行任何东西。

https://github.com/Fanzzzd/repo-wizard

## 小红书

**让 agent 改代码，我的目录在我点收下之前一个字节都不变**

Repo Wizard 是一种新的编程 harness。agent 在你目录的私有副本里改，检查在另一份全新的副本里跑。你点收下之前，目录不变。结论只看检查实际做了什么。

桌面界面那张图里，目标是"超过 100 美元的订单打九折"。agent 在副本里改了 2 个文件，检查在另一份副本里跑了 `npm test`，5 个测试，退出码 0。卡片上写着 The check passed in a fresh copy.，下面是 Accept、View diff、Refine 和 Discard。这张图是内置示例的一次录制运行，agent 这一步是回放。

终端那张图是同一件事，命令是 `rw tui --demo`。这一张里的检查是真实执行的，agent 那一步按脚本回放。

检查通过只说明检查通过了，不能当作改得对的证明，所以我还是会点开 diff 看一眼。另外，试跑副本不是沙箱，agent 和检查命令都以你的系统权限运行。

## 微信 / 公众号

**Repo Wizard：agent 在副本里改，检查在另一份副本里跑**

Repo Wizard 是一种新的编程 harness。agent 在你目录的私有副本里改，检查在另一份全新的副本里跑。你点收下之前，目录不变。结论只看检查实际做了什么。

让编程 agent 改代码，最后往往是一长串聊天记录和一句"已完成"。改了哪些文件，测试跑没跑，跑的是不是这一版改动，都得自己翻。更麻烦的是，agent 是直接在你的目录里动手的。

Repo Wizard 的流程有四步：Copy、Agent、Check、Result。harness 先给你的目录做一份私有副本，agent 带着它自己的工具在副本里改。harness 取出改动，放到另一份 agent 没碰过的全新副本里，跑你项目自己的检查命令。结果卡片上是一句固定的话，依据只有退出码、解析出的检查输出和 diff。只有"The check passed in a fresh copy."带绿色标记。可识别的摘要显示实际执行了 0 个测试、改动动了已有的测试文件、根本没有检查，这几种情况各有各的句子，都不给绿色。检查之后目录又变了，原来的结论作废，需要重新运行。

你点 Accept，改动才写进目录，要么全部文件，要么一个都不写。收下之后还能 Undo，文件按原来的字节放回。

几条限制。检查通过只说明你的检查通过了，不能当作改动正确的证明，所以 diff 一键可看。试跑副本不是沙箱：agent、setup 命令和检查都以你的系统权限运行，可能影响目录之外的东西，Undo 撤不回这些影响。服务商可能收到代码，也可能按次收费。

它通过 ACP 驱动 agent，有桌面应用、终端界面（`rw tui`）和命令行（`rw run`）三种用法。两个任务要改同一批文件时，可以给其中一个新建独立的 Git 工作树。

想先看看效果，可以运行 `rw tui --demo`。它在临时目录里跑内置示例，agent 这一步按脚本回放，检查是真实执行的。在仓库根目录运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"`，可以在浏览器里看桌面界面的录制示例，页面不会执行任何东西。

https://github.com/Fanzzzd/repo-wizard

### 朋友圈

Repo Wizard，一种新的编程 harness。agent 在你目录的私有副本里改，检查在另一份全新的副本里跑。你点收下之前，目录不变。结论只看检查实际做了什么。检查通过不等于改对了，所以 diff 一键可看。终端里跑 `rw tui --demo` 就能试，agent 那一步是脚本回放，检查是真跑的。

## Maintainer checklist

- Build the release binary first: `cargo build --manifest-path src-tauri/Cargo.toml --locked --release --no-default-features --bin rw`. After `pnpm install`, run `uv run scripts/render_oss_assets.py` on macOS with Chrome and PingFang SC. It builds the web app, captures the sample at 2× in a disposable browser profile and renders the terminal frames from `rw tui --demo --snapshot-json`. It refuses a debug binary, refuses a binary older than `src-tauri/Cargo.toml`, `Cargo.lock` or any file under `src-tauri/src`, and stops when any gate fails. The window frames, backdrop and hero type are presentation artwork. The [CLI figure](assets/benchmark-v13.svg) is checked separately.
- Inspect the [banner](assets/banner.png) at native resolution and at 320 px. It should read as the hero before anything else, with two windows: the desktop app on the recorded sample and, in front, `rw tui`. The terminal must cover only the empty lower right of the result card. The script measures this on the banner and on both cards: the terminal may not touch any word, step, fact or button of the desktop window. The desktop header must show **Sample · nothing runs here** and the terminal must show **SAMPLE**. The terminal frame has one column and no task list.
- Inspect the [task sheet](assets/workspace.png), the [diff](assets/diff.png) and the [terminal UI](assets/tui.png). The task sheet shows Copy, Agent 2 files, Check passed and the card "The check passed in a fresh copy." with the line "Sample · recorded run of the bundled shop-app. Nothing ran here and nothing is written." The diff header reads "Diff · 2 files +6 -1", its footer reads "Sample · recorded: The check passed in a fresh copy." and its buttons read **Accept only this file** and **Accept**. The terminal frame shows the same counts and the same sentence. These numbers come from `samples/shop-app/run.json`, and the script fails when the binary and the recording disagree. It also fails when any text or control in a capture reads "Simulate", and it clicks Accept, Undo and View diff on the sample to confirm that each button does what its label says.
- Caption every published sample image with two facts: the agent step is a replay, and whether the check ran (`rw tui --demo`: real `npm test`; desktop sample: recorded).
- The default QA directory is `/tmp/rw-v2-qa/`. It holds the 320 px thumbnails, the Draft, Applied and dark views, the narrow task sheet and diff, and `provenance.json` with the binary's sha256, build time, `rw --version` and the recorded run facts. Use `RW_CAPTURE_DIR` to choose a different output directory. Run `uv run scripts/check_layout.py` for the state gallery at 1200 × 800 and 390 × 844: contrast in every theme, accessible names, the keyboard walk, pointer targets and 200% zoom.
- Use the [English card](assets/social-preview.png) for GitHub and X. For 小红书 and 朋友圈, start with the [square card](assets/social-preview-zh-square.png), then show the task sheet and the terminal UI. Both cards show the whole desktop window with the terminal over its empty space. The desktop text is small there (scale 0.27 and 0.40 against 0.72 on the banner), so use the banner where the result card must be readable.
- Replace `[tag]`, use absolute links in published release notes, and verify downloads, checksums and platform requirements for that build. Keep the [benchmark report](BENCHMARKS.md) separate from product claims.
