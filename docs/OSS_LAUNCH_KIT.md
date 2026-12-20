# Repo Wizard launch drafts

Unpublished · [Source](https://github.com/Fanzzzd/repo-wizard) · Apache-2.0

## GitHub About

Build prompts from local files, compare AI patches side by side and review each change before applying it. Desktop app and standalone Rust CLI.

**Topics**

`developer-tools`, `code-review`, `agent-client-protocol`, `diff`, `monaco-editor`, `rust`, `tauri`, `cli`

## Show HN

**Show HN: Repo Wizard – Turn an AI chat reply into a reviewable patch**

I often have a file open in one window and a chat in another. Getting the right code into the prompt takes a few minutes. Getting five edited files back out of a long reply takes longer.

Repo Wizard puts the file tree, code and prompt side by side. Check a few files, copy the prompt to your chat, then paste the whole Markdown reply back. You get a diff against a local snapshot and can apply or revert each file.

If you use local ACP agents, you can give several of them the same prompt. The sample shows why I wanted this. Two patches both retry a failed webhook, but only one keeps the same idempotency key when a queue redelivers the event. The other has the better test. In Patch Arena you can keep one file from each.

Try the sample from a checkout with `pnpm install` and `pnpm web:dev --open "?demo=1"`. It runs in memory with scripted replies. Real model calls can cost money. Only run agents and checks you trust, and test the files you combine.

What’s the first change you’d want to split more finely than a file?

https://github.com/Fanzzzd/repo-wizard

## X

**Post** · [English card](assets/social-preview.png)

Two AI patches fix a webhook retry. One handles queue redelivery. The other has the test I want. Repo Wizard lets me keep a file from each, then review them together. Try the sample without an API key. https://github.com/Fanzzzd/repo-wizard

**Reply** · [Workspace](assets/workspace.png)

You can also use a regular AI chat. Check files while reading the code, copy the prompt, and paste the full reply back to get a diff. No local agent required.

**Separate CLI post**

Our CLI-only study paired frozen rw v13 with stock Codex on 76 tasks using gpt-6.3-astra medium, one rollout per arm. Solved 62/76 vs 60/76. Verdict TIE_INCONCLUSIVE. The median latency interval crossed the 0.90 ceiling.

https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

## GitHub release

**Repo Wizard [tag] · Compose, compare and review in one workspace**

The file tree, Monaco preview and prompt composer now stay open together. Resize the panes, sort the selection by token count and toggle reusable instructions as you read.

- **Copy & Paste** works with your existing AI chat. Use Preview to inspect the prompt and Review to inspect the reply.
- **Agent** connects one local ACP provider. **Compare** sends a shared prompt to two to four distinct agent/model combinations. In **Patch Arena**, choose a version per file. In **Review**, check the result against the snapshot.
- **Run & Verify** selects its own context, temporarily writes files and runs your command. Commands can have lasting effects. Test mixed selections separately.
- **Related files** opens dependencies and the import map. **Signals** can turn file relationships and available Git history into a starting question or task.
- The desktop launcher `repowizard` opens a folder. Download the separate `rw` archive for headless tasks. Check the archive against the adjacent `.sha256` and extracted files against the enclosed `SHA256SUMS.txt`.

Back up your work. Review writes one file at a time. Earlier writes remain if a batch fails. Finish removes the backup. Compare declines ACP writes and terminal access, but local executables retain their OS permissions. Providers can receive code and bill for each run.

Windows desktop builds require WebView2. See [platform prerequisites](../CONTRIBUTING.md#prerequisites). The [historical CLI evaluation](BENCHMARKS.md) covers the frozen v13 solver. This release has no new benchmark results.

## V2EX · 分享创造

**做了个桌面工具，把整段 AI 回复贴回来，就能逐个文件看 diff**

我经常一边看代码一边跟 AI 聊。聊完以后，真正花时间的是从一大段回复里找到每个文件，再把改动搬回来。

Repo Wizard 左边勾文件，中间看源码，右边写提示。把提示复制到常用的 AI 对话里，等它答完，把整段 Markdown 贴回来，逐个文件看差异，决定哪些要写进项目。

如果你用本地 ACP 助手，也可以把同一份提示交给几个助手。示例里我选了 A 的实现、B 的测试。结果放在一起还得重新跑测试。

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

也可以从工作区开始，勾选文件，把生成的提示复制到日常使用的 AI 对话里，再粘贴完整回复。桌面端应用改动时会逐个写文件，结束审查会删除备份。请事先备份，只运行可信的助手和命令。

仓库根目录运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"` 即可体验内存示例。

https://github.com/Fanzzzd/repo-wizard

### 朋友圈

同一个 webhook，进程内重试和队列重新投递，测的是两件事。把这个例子做进了 Repo Wizard，试试能不能一眼看出两份补丁的区别。

## Maintainer checklist

- Run `uv run scripts/render_oss_assets.py` on macOS with Chrome after `pnpm install`. The script builds the web app, exercises the in-memory sample at 2×, frames the captures, checks the [CLI figure](assets/benchmark-v13.svg) and prints the QA directory. Its window chrome is presentation artwork.
- Check the [banner](assets/banner.png) and [workspace](assets/workspace.png) at full width and 320px. In [Patch Arena](assets/compare.png), check A for the sender and B for its test. In [Review](assets/review.png), check three pending files and “No checks run”.
- Use the [English card](assets/social-preview.png) for GitHub and X. For 小红书 and 朋友圈, start with the [square card](assets/social-preview-zh-square.png), then show Patch Arena and Review.
- Replace `[tag]`, use absolute links in published release notes, and verify downloads, checksums and platform requirements for that build. Keep the [benchmark report](BENCHMARKS.md) separate from product claims.
