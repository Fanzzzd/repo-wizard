# Repo Wizard launch drafts

Unpublished · [Source](https://github.com/Fanzzzd/repo-wizard) · Apache-2.0

## GitHub About

Run local coding agents over ACP, compare patches file by file and review changes against a snapshot. Desktop app and standalone Rust CLI.

**Topics**

`developer-tools`, `code-review`, `agent-client-protocol`, `diff`, `monaco-editor`, `rust`, `tauri`, `cli`

## Show HN

**Show HN: Repo Wizard – Run coding agents and choose a patch for each file**

I wanted the implementation from one agent and the regression test from another. In Repo Wizard I can run both agents on the same task, put their proposed files side by side, and pick a version for each file. I then get one diff against a snapshot of my repository.

The sample shows a webhook sender. Both patches retry a failed request. One also keeps the same idempotency key when the queue redelivers the event. The other has a test that checks the key across retries. I’d take the implementation from A, the test from B and add a redelivery test.

The desktop app connects to local agents through the Agent Client Protocol. For a single agent, Run & Verify can give a failed check back to the agent for one repair attempt. It writes temporary edits and runs your command. Use trusted executables and expect providers to see the context you send. For terminal tasks, the standalone `rw` CLI can pack context and run a check.

Try the sample from a checkout with `pnpm install` and `pnpm web:dev --open "?demo=1"`. It uses prepared proposals in memory. No provider calls.

What’s the first change you’d want to split more finely than a file?

https://github.com/Fanzzzd/repo-wizard

## X

**Post** · [English card](assets/social-preview.png)

Give two coding agents the same bug. Keep A’s fix and B’s test. Repo Wizard lets you compare proposals file by file, then review the result against a snapshot. Try the sample without an API key. https://github.com/Fanzzzd/repo-wizard

**Reply** · [Workspace](assets/workspace.png)

The desktop app connects to local agents over ACP. With one agent, Run & Verify can send a failed check back for a repair. With several, Patch Arena lets you pick each file. Rerun tests on the combination.

**Separate CLI post**

Our CLI-only study paired frozen rw v13 with stock Codex on 76 tasks using gpt-6.3-astra medium, one rollout per arm. Solved 62/76 vs 60/76. Verdict TIE_INCONCLUSIVE. The median latency interval crossed the 0.90 ceiling.

https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

## GitHub release

**Repo Wizard [tag] · Run coding agents and compare their patches**

Connect local coding agents over ACP, run them against the same task and review their patches alongside the code. The file tree, Monaco preview and agent controls stay open together.

- **Agent** connects one local ACP provider. **Compare** sends a shared prompt to two to four distinct agent/model combinations. In **Patch Arena**, choose a version per file. In **Review**, check the result against the snapshot.
- **Run & Verify** selects its own context, temporarily writes files and runs your command. Commands can have lasting effects. Test mixed selections separately.
- **Related files** opens dependencies and the import map. **Signals** can turn file relationships and available Git history into a starting question or task.
- The desktop launcher `repowizard` opens a folder. Download the separate `rw` archive for headless tasks. Check the archive against the adjacent `.sha256` and extracted files against the enclosed `SHA256SUMS.txt`.

For manual browser chat, enable **Copy & Paste** under **Settings → Legacy**. It’s off by default.

Back up your work. Review writes one file at a time. Earlier writes remain if a batch fails. Finish removes the backup. Compare declines ACP writes and terminal access, but local executables retain their OS permissions. Providers can receive code and bill for each run.

Windows desktop builds require WebView2. See [platform prerequisites](../CONTRIBUTING.md#prerequisites). The [historical CLI evaluation](BENCHMARKS.md) covers the frozen v13 solver. This release has no new benchmark results.

## V2EX · 分享创造

**给几个编程助手同一道题，能不能留下 A 的实现、B 的测试？**

我写了个桌面工具 Repo Wizard。它通过 ACP 直接连接本机的编程助手。左边勾文件，中间看代码，右边给几个助手布置同一个任务。

内置示例里，两份补丁都能让 webhook 在超时后重试。但队列把同一条消息重新投递时，只有 A 能沿用之前的幂等键。B 的测试写得更细，会检查两次 HTTP 请求用的键是否相同。我在 Patch Arena 里选了 A 的实现、B 的测试，再对照本地快照看整组改动。混选后还要重跑测试。

只用一个助手时，可以开 Run & Verify，让助手根据检查结果再改一次。这个操作会临时写文件、执行命令。习惯用终端的话，也有独立的 `rw` 命令行工具。

仓库根目录运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"` 就能试。示例在内存里跑，不需要模型账号。真实调用会把代码交给配置的服务商，也可能分别收费。

https://github.com/Fanzzzd/repo-wizard

## 小红书

**两个助手改同一个 bug，我各留了一个文件**

翻到第二张，看第 6 行。A 沿用事件 ID，B 每次调用函数都生成一个新键。第一次请求超时，两份代码都能重试。队列把同一事件再投一遍，区别就出来了。

我选了 A 的实现和 B 的测试。第三张是混选后的审查页。B 只测了重试，还得补一条重复投递的测试。图里是 Repo Wizard 的内置示例。

## 微信 / 公众号

**重试通过了，为什么重复投递还会出错？**

假设接收方已经处理了 webhook，网关却返回 504。worker 重试一次，收到成功响应。如果它还没确认消息就重启了，队列可能再次投递同一事件。接收方靠幂等键识别重复请求，这个键能不能跨两次调用保持一致？

打开 Repo Wizard 示例里的 Patch Arena，对照 `deliver.js` 第 6 行。A 用 `event.id`，B 在每次调用 `deliver()` 时生成一个新 UUID。两份代码都在重试循环外取键，所以一次调用里的两次 HTTP 请求用的是同一个键。再次调用函数时，只有 A 还能拿到原来的键。

在 `deliver.js` 上点 **Use A**，在 `deliver.test.js` 上点 **Use B**，再带上两边相同的 `retry.js`。点 **Review 3 files**，就能对照快照看改动。B 的测试检查了重试时的键。要覆盖重新投递，可以把同一个事件交给 `deliver()` 两次，比较两次发出的键。混选本身不会运行检查。

在自己的项目里，打开桌面端，通过 ACP 连接可信的本机助手。选 Compare 可以让多个助手处理同一任务，选 Agent 则能用 Run & Verify 临时写入改动并跑检查。服务商可能收到代码，也可能分别收费。审查时逐个文件应用，结束后会删除备份，请事先提交或备份代码。

仓库根目录运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"` 即可体验内存示例。

https://github.com/Fanzzzd/repo-wizard

### 朋友圈

用 Repo Wizard 给两个编程助手同一道题，最后选了 A 的实现、B 的测试。打开示例看第 6 行，能看出哪份补丁更能应付队列重复投递吗？

## Maintainer checklist

- Run `uv run scripts/render_oss_assets.py` on macOS with Chrome after `pnpm install`. The script builds the web app, exercises the in-memory sample at 2×, frames the captures, checks the [CLI figure](assets/benchmark-v13.svg) and prints the QA directory. Its window chrome is presentation artwork.
- Check the [banner](assets/banner.png) and [workspace](assets/workspace.png) at full width and 320px. The workspace should show only Agent and Compare, with two prepared proposals and Open Patch Arena. In [Patch Arena](assets/compare.png), check A for the sender and B for its test. In [Review](assets/review.png), check three pending files and “No checks run”.
- Use the [English card](assets/social-preview.png) for GitHub and X. For 小红书 and 朋友圈, start with the [square card](assets/social-preview-zh-square.png), then show Patch Arena and Review.
- Replace `[tag]`, use absolute links in published release notes, and verify downloads, checksums and platform requirements for that build. Keep the [benchmark report](BENCHMARKS.md) separate from product claims.
