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
- Caption the desktop as an in-memory replay and the terminal as scripted edits with real checks.

## GitHub About

A new kind of coding harness. Your agent edits a private copy of your folder, your check runs in a second fresh copy, your folder changes only when you accept, and the verdict comes only from what the check did. Desktop app, terminal UI and CLI.

**Topics**

`developer-tools`, `coding-agents`, `agent-harness`, `code-review`, `agent-client-protocol`, `tui`, `diff`, `git-worktree`, `rust`, `tauri`, `cli`

## Show HN

**Show HN: Repo Wizard, a harness that checks an agent's change in a fresh copy before it reaches your folder**

I wanted to give my coding agent a second instruction without accepting its first edit. Repo Wizard starts the agent in a private copy of my folder. It applies the captured change to another fresh copy for my check. Each instruction adds a step I can inspect. I can go back, fork a different version and compare the latest step with the whole change. My folder changes only when I accept.

The result is one of 12 fixed states, computed only from what the harness observed: the exit code, the parsed check output, the diff and the folder fingerprint. Agent text never affects it. Only "The check passed in a fresh copy." gets the green mark. A check that exits 0 says "The check finished without running any tests." when a recognized summary reports zero executed tests. A change that edits existing tests names them and is not green. If the folder changes after the check, the result is stale and Accept is refused.

It drives an agent over ACP and runs as a desktop app, a terminal UI (`rw tui`) and a CLI (`rw run`) on one engine. `rw run` writes nothing by default, has an exit code per outcome class and prints a JSON receipt with `--json`.

The limits. A passed check means my check passed. It is not proof that the change is correct, so the diff is one key away. A trial copy is not a sandbox: the agent, the setup command and the check run with my OS permissions and can affect things outside the folder, and Undo cannot reverse those effects. Providers may receive code and charge for each run.

Try the shop-app sample without an API key. Run `rw tui --demo` and follow the [three instructions](../README.md#try-the-sample). The edits are scripted. Each step runs `npm test` in a fresh copy. For the desktop replay, run `pnpm install` and `pnpm web:dev --open "?demo=1&state=steps3"`. The browser replays the same three steps in memory without running commands or writing files.

Which files or check details would you want to see before accepting a change?

https://github.com/Fanzzzd/repo-wizard

## X

**Post** · [English card](assets/social-preview.png)

Repo Wizard checks your agent's edits in a fresh copy. Review one step or the whole change before writing to your folder. The picture shows a desktop replay in memory and `rw tui --demo` with scripted edits and real `npm test` runs.

**Reply** · [Terminal UI](assets/tui.png)

The terminal frame comes from `rw tui --demo`. Three scripted edits added a discount, capped it at $50 and excluded gift cards. The real `npm test` runs reported 5, 7 and 9 tests in fresh copies. The last step changed two files. Four files were pending in total.

**Reply** · [Desktop app](assets/workspace.png)

The desktop screenshot replays those three steps in memory. Select **This step** to compare steps 2 and 3, or **Whole change** to see all four pending files. A passing check does not establish correctness.

**Separate CLI post**

Our CLI-only study paired frozen rw v13 in terminal mode with stock Codex on 76 tasks using gpt-6.3-astra medium, one rollout per arm. Solved 62/76 vs 60/76. Verdict TIE_INCONCLUSIVE. The median latency interval crossed the 0.90 ceiling. The desktop app, rw tui and rw run with an ACP agent were not benchmarked.

https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

## GitHub release

**Repo Wizard [tag]**

A new kind of coding harness. Your agent edits a private copy of your folder. Your check runs in a second, fresh copy. Your folder changes only when you accept. The verdict comes only from what the check did.

- **Trial engine.** The desktop app, `rw tui` and `rw run` share one engine. The agent runs in a private copy with its own tools. The check runs in a second, fresh copy that holds your files plus the change. From Run until Accept nothing is written in your folder.
- **Verdict.** Every result is one of 12 states with a fixed sentence. Only `passed` shows the green mark. A successful check gets the zero-test verdict when a recognized summary reports zero executed tests. Non-test checks, changes to existing tests and unchecked changes each have their own state. The [verdict table](../README.md#verdict-table) lists all of them.
- **Steps and writes.** Type a follow-up directly or use **Back one** to branch before accepting. Sending a correction while working restarts from the clean parent. Drafts block writes. **Accept** writes the selected files together. **Undo write** restores the previous bytes and modes of the last write. A changed folder makes a pending result `stale`.
- **Trust prompt.** Discovery only looks for executables. The first connection or run in a folder asks you to acknowledge the limits below. Connect lists models in an empty private directory. `rw run` needs `--trust`.
- **`rw run`.** Review only by default. `--apply` writes a `passed` result, `--apply-anyway` also writes a result that is not green, and `rw undo` restores it. One exit code per outcome class. `--json` prints the receipt.
- **`rw tui`.** Resume the last task or start another with `rw tui --new`. Use `/diff step`, `/diff`, `/back`, `/accept` and `/undo-write`. A fresh `y` confirms a write. In `rw tui --demo` the edits are scripted and `npm test` runs for real.
- **Desktop app.** Read the step ladder, the folder line and the current sheet. **Requested** quotes your instructions, **Changed** lists file operations and **Check** reports the receipt. **Agent says** is unverified. Compare **This step** with **Whole change**, then continue from the written files. The terminal has **Shell** and **Check** tabs. **New task in a worktree** creates a branch and folder.

Removed in this release: the loop that tried a change inside your folder and put the files back, Patch Arena and the side-by-side comparison of two to four agents, the dependency map and repository signals views, and the EvoKit records dialog. Saved comparison tasks open as single tasks.

Manual **Legacy prompt copy** is off by default and can be enabled under **Settings → Legacy**.

The limits. A passed check means your check passed. It is not proof that the change is correct. A trial copy is not a sandbox. The agent, the setup command and the check run with your OS permissions and can affect things outside the folder. Accept and Undo cover the files of the change inside your folder, and effects outside it are not undone. Providers can receive code and bill for each run.

The desktop launcher `repowizard` opens a folder. Download the separate `rw` archive for `rw tui` and headless tasks. Check the archive against the adjacent `.sha256` and extracted files against the enclosed `SHA256SUMS.txt`.

Repo Wizard 2.0 supports **macOS and Linux**. Windows stays on **1.16.3** because checks require a Unix shell. The [historical CLI evaluation](BENCHMARKS.md) covers the frozen v13 solver in terminal mode. The desktop app, `rw tui` and `rw run` with an ACP agent use the trial engine and were not benchmarked. This release has no new benchmark results.

## V2EX · 分享创造

**Repo Wizard：agent 在目录副本里改，检查在另一份全新副本里跑，收下之前目录不变**

Repo Wizard 是一种新的编程 harness。agent 在我目录的私有副本里改，检查在另一份全新的副本里跑。我点收下之前，目录不变。结论只看检查实际做了什么。

我想先让 agent 改一次，再补一句要求，最后一起决定写不写。Repo Wizard 把每次改动记成一步。我可以退回上一步试别的做法，也能切换 This step 和 Whole change，看这一步和累计改动的区别。输入框里有草稿时不能写入。点 Accept 收下后，下一步从实际写入的文件开始。Undo write 只撤销最近一次写入。

结果是 12 种固定状态之一，依据只有 harness 亲眼看到的东西：退出码、解析出的检查输出、diff 和目录指纹。agent 说什么都不影响结论。只有"The check passed in a fresh copy."带绿色标记。检查退出码为 0 且能识别的测试摘要显示实际运行了 0 个测试时，才会写"The check finished without running any tests."。改动动了已有的测试文件，当前页会点名，也不给绿色。检查之后目录又变了，结果作废，Accept 会被拒绝。

它通过 ACP 驱动 agent，有桌面应用、终端界面（`rw tui`）和命令行（`rw run`）三种用法，用的是同一个引擎。`rw run` 默认什么都不写，每类结果有自己的退出码，加 `--json` 打印回执。

几条限制先说清楚。检查通过只说明我的检查通过了，不能当作改动正确的证明，所以 diff 一键可看。试跑副本不是沙箱：agent、setup 命令和检查都以我的系统权限运行，可能影响目录之外的东西，Undo 撤不回这些影响。服务商可能收到代码并按次收费。

不用模型账号就能试。按[示例里的三句话](README.zh-CN.md#试用示例)操作，`rw tui --demo` 会在临时项目里按脚本编辑，每一步都在全新副本中实际运行 `npm test`。在仓库根目录运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1&state=steps3"` 可以看桌面界面。浏览器只在内存里回放，不执行命令，也不写文件。

https://github.com/Fanzzzd/repo-wizard

## 小红书

**给购物车加折扣，三次修改一起审阅**

Repo Wizard 是一种新的编程 harness。agent 在你目录的私有副本里改，检查在另一份全新的副本里跑。你点收下之前，目录不变。结论只看检查实际做了什么。

桌面图在内存中回放了三步。先给超过 100 美元的订单打九折，再把优惠封顶在 50 美元，最后让礼品卡保持原价。点 This step 只看最后改的 2 个文件，Whole change 里能看到累计待写的 4 个文件。

终端图来自 `rw tui --demo`。三次编辑用的是脚本，每次都在全新副本里实际运行 `npm test`，分别执行了 5、7、9 个测试。

检查通过只说明检查通过了，不能当作改得对的证明，所以我还是会点开 diff 看一眼。另外，试跑副本不是沙箱，agent 和检查命令都以你的系统权限运行。

## 微信 / 公众号

**Repo Wizard：agent 在副本里改，检查在另一份副本里跑**

Repo Wizard 是一种新的编程 harness。agent 在你目录的私有副本里改，检查在另一份全新的副本里跑。你点收下之前，目录不变。结论只看检查实际做了什么。

让编程 agent 改代码，最后往往是一长串聊天记录和一句"已完成"。改了哪些文件，测试跑没跑，跑的是不是这一版改动，都得自己翻。更麻烦的是，agent 是直接在你的目录里动手的。

agent 带着自己的工具在私有副本里改代码。Repo Wizard 把改动放进另一份全新副本，运行你选定的检查命令。步骤列表记下每次要求，当前页把文件变化、检查回执和 agent 原话分开。运行中追加要求，会停掉这次尝试，从干净的父步骤重新开始。

Back one 只退一步，不动目录。你点 Accept，改动才写进目录。写入后可以马上继续输入，下一步从实际写入的文件开始。Undo write 只撤销最近一次写入，恢复文件内容和权限。

几条限制。检查通过只说明你的检查通过了，不能当作改动正确的证明，所以 diff 一键可看。试跑副本不是沙箱：agent、setup 命令和检查都以你的系统权限运行，可能影响目录之外的东西，Undo 撤不回这些影响。服务商可能收到代码，也可能按次收费。

它通过 ACP 驱动 agent，有桌面应用、终端界面（`rw tui`）和命令行（`rw run`）三种用法。两个任务要改同一批文件时，可以给其中一个新建独立的 Git 工作树。

想先看看效果，可以运行 `rw tui --demo`，按脚本完成三次编辑，每次都实际跑 `npm test`。运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1&state=steps3"` 可以看桌面示例的内存回放。

https://github.com/Fanzzzd/repo-wizard

### 朋友圈

Repo Wizard 让 agent 在副本里改代码，你可以先看每一步的文件变化和检查结果，再决定是否写入。桌面图是三步示例的内存回放，终端图来自 `rw tui --demo`，三次编辑按脚本执行，检查是真跑的。检查通过不等于改对了。

## Maintainer checklist

- Build the release binary first: `CARGO_BUILD_JOBS=4 cargo build --release --locked --manifest-path src-tauri/Cargo.toml --no-default-features --bin rw`. After `pnpm install`, run `uv run scripts/render_oss_assets.py` on macOS with Chrome and PingFang SC. It builds the web app, captures the sample at 2× in a disposable browser profile and renders the terminal frames from `rw tui --demo --color truecolor --snapshot-json 100x28 --until steps3`. It refuses a debug binary, refuses a binary older than `src-tauri/Cargo.toml`, `Cargo.lock` or any file under `src-tauri/src`, and stops when any gate fails. The window frames, backdrop and hero type are presentation artwork. The [CLI figure](assets/benchmark-v13.svg) is checked separately.
- Inspect the [banner](assets/banner.png) and both social images at full size and at 320 px. The terminal may overlap only empty margins or window chrome. Keep the step ladder, folder line, verdict, prompt, buttons and both sample labels visible.
- Compare the [desktop in-memory replay](assets/workspace.png), [scoped diff](assets/diff.png) and [scripted TUI with real checks](assets/tui.png) against `samples/shop-app/demo_task.json`. Expect 4 files (+34 -1) in **Whole change**, 2 files (+18 -1) in **This step**, and 9 tests at exit 0. Confirm the three recorded hashes and check counts match the fresh terminal snapshots.
- Identify the in-memory desktop replay and the scripted TUI edits with real `npm test` checks in every caption and alt text.
- The default QA directory is `/tmp/rw-v2-qa/`. It holds the 320 px thumbnails, the Draft, Applied and dark views, the narrow task sheet and diff, and `provenance.json` with the binary's sha256, build time, `rw --version` and the recorded run facts. Use `RW_CAPTURE_DIR` to choose a different output directory. Run `uv run scripts/check_layout.py` for the state gallery at 1200 × 800 and 390 × 844: contrast in every theme, accessible names, the keyboard walk, pointer targets and 200% zoom.
- Use the [English image](assets/social-preview.png) for GitHub and X. For 小红书 and 朋友圈, start with the [Chinese square](assets/social-preview-zh-square.png) and include the full-size sheet and terminal images for reading the details.
- Replace `[tag]`, use absolute links in published release notes, and verify downloads, checksums and platform requirements for that build. Keep the [benchmark report](BENCHMARKS.md) separate from product claims.
