# Repo Wizard launch drafts

Unpublished · [Source](https://github.com/Fanzzzd/repo-wizard) · Apache-2.0

## Positioning

Lead every surface with what Repo Wizard is. Threads and Git worktrees are plumbing that most harnesses share, so they stay out of headlines.

- **Headline** — A new kind of coding harness.
- **One sentence** — Repo Wizard is a harness for coding agents with no chat transcript: you pick the context, compare the patches local agents return, keep one version per file and review the result against a snapshot. The same Rust engine runs headless in the `rw` CLI.
- **标题** — 一种新的编程 harness
- **一句话** — Repo Wizard 是一种没有聊天记录的编程 harness。你自己选上下文，并排比较本机助手交回的补丁，每个文件留一个版本，再对照快照审查。同一套 Rust 引擎也能在 `rw` 命令行里无界面运行。

## GitHub About

A new kind of coding harness. No chat transcript. Pick the context, compare patches from local agents file by file and review the result against a snapshot. Desktop app and standalone Rust CLI.

**Topics**

`developer-tools`, `coding-agents`, `agent-harness`, `code-review`, `agent-client-protocol`, `diff`, `git-worktree`, `monaco-editor`, `rust`, `tauri`, `cli`

## Show HN

**Show HN: Repo Wizard – A coding harness with patches to compare and no chat**

Repo Wizard is a harness for coding agents with no chat transcript. I pick the files an agent reads and see what they cost in tokens. A run returns a patch. Two agents on the same task return two patches, and I keep one version per file.

Each task opens on the code, with the task and current round pinned above it. I can leave for another task, come back to a comparison and see which files I picked. Tasks that touch the same file can each take their own Git worktree.

The sample includes two proposed fixes for a webhook that times out with a 504. A uses the event ID. B generates a UUID once per `deliver()` call. B’s test checks that an HTTP retry reuses the key, so it passes with either fix. Only A keeps the key when the queue hands the same event to a new worker. I’d keep A’s sender and B’s test, then add a test that calls `deliver()` twice.

Try it from a checkout with `pnpm install` and `pnpm web:dev --open "?demo=1"`. Click **Open Patch Arena**. The browser uses prepared proposals and simulates worktrees and writes in memory.

The desktop app connects to local coding agents over ACP. Use trusted commands. Agents keep their OS permissions, and providers may receive code and charge for each run. Run & Verify writes temporary changes and runs your check command, which can have lasting effects. Test any combination of patches separately.

Would you pick whole files here, or are there changes you’d want to split within a file?

https://github.com/Fanzzzd/repo-wizard

## X

**Post** · [English card](assets/social-preview.png)

Repo Wizard is a new kind of coding harness. No chat transcript. Two agents return patches, you keep A’s fix and B’s test, then check one diff against your files. Try the webhook sample without an API key. https://github.com/Fanzzzd/repo-wizard

**Reply** · [Workbench](assets/workspace.png)

Switch from the 504 fix to the 503 experiment. The branch, code and selected files change together. Switch back and your patch picks are still there. In the sample, check line 6. Which key survives a second delivery of the same event?

**Separate CLI post**

Our CLI-only study paired frozen rw v13 with stock Codex on 76 tasks using gpt-6.3-astra medium, one rollout per arm. Solved 62/76 vs 60/76. Verdict TIE_INCONCLUSIVE. The median latency interval crossed the 0.90 ceiling.

https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

## GitHub release

**Repo Wizard [tag] · A coding harness without the chat transcript**

Pick the context, compare the patches local agents return file by file and review your picks against a snapshot.

- **Center · Workbench** — The task spec and numbered rounds stay above Monaco. Until an agent is connected, the run button connects it and the line below says what is missing. Follow each run on an agent card, expand the log or cancel. **Compare** sends the same prompt to two to four distinct ACP provider/model pairs. Pick one version per file in **Patch Arena**, where each tab shows the pick and its line count, and check the combined changes in **Review**. **Run check** reports the exit status of your check command for the applied files. There’s no chat transcript to scroll through.
- **Right · Files** — Browse the tree with 89 file and folder icons, send each selected file as **Full** or **Outline**, sort selected files by token count and follow dependencies under **Related files**. The inspector folds away for split diffs. Click **Files** to reopen it.
- **Left · Threads** — One project row sits above the thread list. **+** starts a thread on the current checkout. The branch icon, **New worktree thread**, creates a separate Git worktree on a new branch. The filter icon searches threads and narrows them by status. Finish a review before switching worktrees. Removing a managed checkout keeps its branch. Force removal discards uncommitted files.

Manual **Copy & Paste** is off by default and can be enabled under **Settings → Legacy**.

Use trusted executables. Compare declines ACP writes and terminal access, but local programs keep their OS permissions. Providers can receive code and bill for each run. **Run & Verify** selects context for one agent, temporarily writes files and runs your command. Commands can have lasting effects.

Back up your work. **Apply file** writes immediately. Earlier writes remain if a batch fails. **Finish review** releases the backup. Run your tests on the combination you picked.

The desktop launcher `repowizard` opens a folder. Download the separate `rw` archive for headless tasks. Check the archive against the adjacent `.sha256` and extracted files against the enclosed `SHA256SUMS.txt`.

Windows desktop builds require WebView2. See [platform prerequisites](../CONTRIBUTING.md#prerequisites). The [historical CLI evaluation](BENCHMARKS.md) covers the frozen v13 solver. This release has no new benchmark results.

## V2EX · 分享创造

**Repo Wizard，一种没有聊天记录的编程 harness**

Repo Wizard 是一种新的编程 harness，用来驱动本机的编程助手。它没有聊天记录。助手读哪些文件由我勾选，一次运行交回一份补丁。两个助手做同一个任务就有两份补丁，每个文件留一个版本。

点进任务，中间直接显示代码，上方是这轮的任务说明和助手配置。右边勾选文件，可以按 token 数排序、查依赖。并排比较补丁时，文件树会自动收起。左边列出各个任务的分支和进度，两个任务要改同一个文件时，可以各开一个 Git 工作树。

内置示例里有两份 504 修复方案。A 用事件 ID 做幂等键，B 每次调用 `deliver()` 时生成一个 UUID。B 的测试会检查同一次调用里的两次 HTTP 请求是否复用了键，两份实现都能通过。队列重新投递时，只有 A 能沿用上次的键。所以我选 A 的实现、B 的测试，再补一个重复投递的用例。

在仓库根目录运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"` 就能试。示例里的工作树和文件操作都在内存里模拟，不需要模型账号。桌面端通过 ACP 连接本机助手。请使用可信程序，服务商可能收到代码并按次收费。Run & Verify 会临时写入文件并执行检查命令，混选补丁后还得自己跑一次测试。

https://github.com/Fanzzzd/repo-wizard

## 小红书

**两个助手改同一个 bug，我各留了一个文件**

翻到第二张，看第 6 行。A 用事件 ID，B 每次调用 `deliver()` 都生成一个新键。第一次请求超时，两份代码都能重试。队列把同一事件再投一遍，区别就出来了。

我选了 A 的实现和 B 的测试。第三张是混选后的审查页。B 只测了重试，还得补一条重复投递的测试。图里是 Repo Wizard 的内置示例。

## 微信 / 公众号

**重试通过了，为什么重复投递还会出错？**

假设接收方已经处理了 webhook，网关却返回 504。worker 重试一次，收到成功响应。如果它还没确认消息就重启了，队列可能再次投递同一事件。接收方靠幂等键识别重复请求，这个键能不能跨两次调用保持一致？

打开 Repo Wizard 示例里的 Patch Arena，对照 `deliver.js` 第 6 行。A 用 `event.id`，B 在每次调用 `deliver()` 时生成一个新 UUID。两份代码都在重试循环外取键，所以一次调用里的两次 HTTP 请求用的是同一个键。再次调用函数时，只有 A 还能拿到原来的键。

在 `deliver.js` 上点 **Use A**，在 `deliver.test.js` 上点 **Use B**，再带上两边相同的 `retry.js`。点 **Review 3 files**，就能对照快照看改动。B 的测试检查了重试时的键。要覆盖重新投递，可以把同一个事件交给 `deliver()` 两次，比较两次发出的键。混选本身不会运行检查。

Repo Wizard 是一种新的编程 harness，没有聊天记录。在自己的项目里，中间看当轮任务和代码，右栏选文件、查依赖，左栏可以为不同任务新建独立的 Git 工作树。桌面端通过 ACP 连接可信的本机助手。选 Compare 可以让多个助手处理同一任务，选 Agent 则能用 Run & Verify 临时写入改动并跑检查。服务商可能收到代码，也可能分别收费。审查时逐个文件应用，结束后会删除备份，请事先提交或备份代码。

仓库根目录运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"` 即可体验内存示例。

https://github.com/Fanzzzd/repo-wizard

### 朋友圈

用 Repo Wizard 给两个编程助手同一道题，最后选了 A 的实现、B 的测试。打开示例看第 6 行，能看出哪份补丁更能应付队列重复投递吗？

## Maintainer checklist

- After `pnpm install`, run `uv run scripts/render_oss_assets.py` on macOS with Chrome and PingFang SC. It builds the app and takes 2× screenshots in a disposable browser profile. The macOS window frame is presentation artwork. The [CLI figure](assets/benchmark-v13.svg) is checked separately.
- Inspect the [banner](assets/banner.png) and [Workbench](assets/workspace.png) at native resolution and 320 px. The banner should read as “a new kind of coding harness” before anything else. In the left rail, check the single project row with its three icons, no filter chip, the three outbox branches and the full thread titles with plain status text. Then check Round 1, Agent and Compare, the **Attach** chips, `src/deliver.js` with all 21 lines and the three selected files. The [Patch Arena](assets/compare.png) tabs should show A’s sender, B’s test and the shared policy, each with its line count. In [Review](assets/review.png), check three pending files, clear +/− signs, “No checks run” and the disabled **Run check**.
- The default QA directory is `/tmp/rw-v2-qa/`. Check dark Workbench, narrow Workbench and Patch Arena, the open thread filter menu, and the disabled Legacy switch in Settings. Review the 320 px thumbnails before publishing. Use `RW_CAPTURE_DIR` to choose a different output directory.
- Use the [English card](assets/social-preview.png) for GitHub and X. For 小红书 and 朋友圈, start with the [square card](assets/social-preview-zh-square.png), then show Patch Arena and Review.
- Replace `[tag]`, use absolute links in published release notes, and verify downloads, checksums and platform requirements for that build. Keep the [benchmark report](BENCHMARKS.md) separate from product claims.
