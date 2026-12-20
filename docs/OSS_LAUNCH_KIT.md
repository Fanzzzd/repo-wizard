# Repo Wizard launch drafts

Unpublished · [Source](https://github.com/Fanzzzd/repo-wizard) · Apache-2.0

## GitHub About

Run coding agents in separate Git worktrees. Compare their patches file by file and review the result against a snapshot. Desktop app and standalone Rust CLI.

**Topics**

`developer-tools`, `git-worktree`, `code-review`, `agent-client-protocol`, `diff`, `monaco-editor`, `rust`, `tauri`, `cli`

## Show HN

**Show HN: Repo Wizard – Coding threads in Git worktrees with per-file patch picks**

The webhook sample has two tasks that both touch `retry.js`. One fixes a 504 retry, the other changes the timing after a 503. I put each task in a separate Git worktree so the two changes can run in parallel.

In Repo Wizard, each thread opens on the code, with the task and current round pinned above it. I can switch branches, come back to a comparison and see which files I picked. There’s no chat history to search.

The sample includes two proposed fixes for the 504. A uses the event ID. B generates a UUID once per `deliver()` call. B’s test checks that an HTTP retry reuses the key, so it passes with either fix. Only A keeps the key when the queue hands the same event to a new worker. I’d keep A’s sender and B’s test, then add a test that calls `deliver()` twice.

Try it from a checkout with `pnpm install` and `pnpm web:dev --open "?demo=1"`. Click **Open Patch Arena**. The browser uses prepared proposals and simulates worktrees and writes in memory.

The desktop app connects to local coding agents over ACP. Use trusted commands. Agents keep their OS permissions, and providers may receive code and charge for each run. Run & Verify writes temporary changes and runs your check command, which can have lasting effects. Test any combination of patches separately.

Would you pick whole files here, or are there changes you’d want to split within a file?

https://github.com/Fanzzzd/repo-wizard

## X

**Post** · [English card](assets/social-preview.png)

A’s fix. B’s test. One diff against your files. In Repo Wizard, pick a patch for each file and keep parallel tasks in separate Git worktrees. Try the webhook sample without an API key. https://github.com/Fanzzzd/repo-wizard

**Reply** · [Workbench](assets/workspace.png)

Switch from the 504 fix to the 503 experiment. The branch, code and selected files change together. Switch back and your patch picks are still there. In the sample, check line 6. Which key survives a second delivery of the same event?

**Separate CLI post**

Our CLI-only study paired frozen rw v13 with stock Codex on 76 tasks using gpt-6.3-astra medium, one rollout per arm. Solved 62/76 vs 60/76. Verdict TIE_INCONCLUSIVE. The median latency interval crossed the 0.90 ceiling.

https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

## GitHub release

**Repo Wizard [tag] · Parallel coding threads in Git worktrees**

Keep changes on separate branches, switch between running tasks and review the combined patch for each task against a snapshot.

- **Left · Threads** — **New thread** shares the current checkout. **Worktree** creates a separate Git worktree on a new branch. Finish a review before switching worktrees. Removing a managed checkout keeps its branch. Force removal discards uncommitted files.
- **Center · Workbench** — The task spec and numbered rounds stay above Monaco. Until an agent is connected, the run button connects it and the line below says what is missing. Follow each run on an agent card, expand the log or cancel. **Compare** sends the same prompt to two to four distinct ACP provider/model pairs. Pick one version per file in **Patch Arena**, where each tab shows the pick and its line count, and check the combined changes in **Review**. **Run check** reports the exit status of your check command for the applied files. There’s no chat transcript to scroll through.
- **Right · Files** — Browse the tree with 89 file and folder icons, send each selected file as **Full** or **Outline**, sort selected files by token count and follow dependencies under **Related files**. The inspector folds away for split diffs. Click **Files** to reopen it.

Manual **Copy & Paste** is off by default and can be enabled under **Settings → Legacy**.

Use trusted executables. Compare declines ACP writes and terminal access, but local programs keep their OS permissions. Providers can receive code and bill for each run. **Run & Verify** selects context for one agent, temporarily writes files and runs your command. Commands can have lasting effects.

Back up your work. **Apply file** writes immediately. Earlier writes remain if a batch fails. **Finish review** releases the backup. Run your tests on the combination you picked.

The desktop launcher `repowizard` opens a folder. Download the separate `rw` archive for headless tasks. Check the archive against the adjacent `.sha256` and extracted files against the enclosed `SHA256SUMS.txt`.

Windows desktop builds require WebView2. See [platform prerequisites](../CONTRIBUTING.md#prerequisites). The [historical CLI evaluation](BENCHMARKS.md) covers the frozen v13 solver. This release has no new benchmark results.

## V2EX · 分享创造

**用 Git 工作树同时改两个问题，回到原任务接着挑补丁**

Repo Wizard 的示例里，修 webhook 的 504 超时和改 503 退避策略，都要动 `retry.js`。我给这两个任务各开了一个 Git 工作树。这样，等一个助手跑检查的时候，就可以切到另一个任务挑补丁。

Repo Wizard 左边按任务列出分支和进度。点进任务，中间直接显示代码，上方是这轮的任务说明和助手配置。右边勾选文件，可以按 token 数排序、查依赖。并排比较补丁时，文件树会自动收起。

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

在自己的项目里，可以从左栏为不同任务新建独立的 Git 工作树。中间看当轮任务和代码，右栏选文件、查依赖。桌面端通过 ACP 连接可信的本机助手。选 Compare 可以让多个助手处理同一任务，选 Agent 则能用 Run & Verify 临时写入改动并跑检查。服务商可能收到代码，也可能分别收费。审查时逐个文件应用，结束后会删除备份，请事先提交或备份代码。

仓库根目录运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"` 即可体验内存示例。

https://github.com/Fanzzzd/repo-wizard

### 朋友圈

用 Repo Wizard 给两个编程助手同一道题，最后选了 A 的实现、B 的测试。打开示例看第 6 行，能看出哪份补丁更能应付队列重复投递吗？

## Maintainer checklist

- After `pnpm install`, run `uv run scripts/render_oss_assets.py` on macOS with Chrome and PingFang SC. It builds the app and takes 2× screenshots in a disposable browser profile. The macOS window frame is presentation artwork. The [CLI figure](assets/benchmark-v13.svg) is checked separately.
- Inspect the [banner](assets/banner.png) and [Workbench](assets/workspace.png) at native resolution and 320 px. Check the three outbox branches, the full thread title, Round 1, Agent and Compare, the **Attach** chips, `src/deliver.js` with all 21 lines and the three selected files. The [Patch Arena](assets/compare.png) tabs should show A’s sender, B’s test and the shared policy, each with its line count. In [Review](assets/review.png), check three pending files, clear +/− signs, “No checks run” and the disabled **Run check**.
- The default QA directory is `/tmp/rw-v2-qa/`. Check dark Workbench, narrow Workbench and Patch Arena, and the disabled Legacy switch in Settings. Review the 320 px thumbnails before publishing. Use `RW_CAPTURE_DIR` to choose a different output directory.
- Use the [English card](assets/social-preview.png) for GitHub and X. For 小红书 and 朋友圈, start with the [square card](assets/social-preview-zh-square.png), then show Patch Arena and Review.
- Replace `[tag]`, use absolute links in published release notes, and verify downloads, checksums and platform requirements for that build. Keep the [benchmark report](BENCHMARKS.md) separate from product claims.
