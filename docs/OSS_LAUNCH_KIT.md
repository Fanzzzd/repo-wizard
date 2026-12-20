# Repo Wizard launch drafts

Unpublished · Apache-2.0 · [Source](https://github.com/Fanzzzd/repo-wizard)

## GitHub About

Compare coding agents’ patches file by file, then review the combined changes. Includes the rw CLI for context packing and checks.

**Topics**

`agent-client-protocol`, `code-review`, `diff`, `developer-tools`, `rust`, `tauri`, `cli`

## Show HN

**Show HN: Repo Wizard – Pick files from two coding agents’ patches**

I wanted the implementation from one patch and the test from another. Reading two diffs against the original file made the one line I cared about hard to find.

Repo Wizard puts the proposed files next to each other. In the scripted webhook example, both versions retry a 504. One generates a fresh UUID on each deliver() call. The other uses event.id. Replaying the same event is where they diverge.

Run `pnpm install` and `pnpm web:dev --open "?demo=1"` from the checkout to try it without a provider. The desktop app uses local ACP agents. They can cost money, and you need to trust the executables. After mixing files I rerun the tests.

I’d like to hear where file-level selection breaks down for your changes.

https://github.com/Fanzzzd/repo-wizard

## X

**Post** · [English card](assets/social-preview.png)

Both patches retry the webhook. Only one keeps the same key after a worker restart. In Repo Wizard’s sample I took A’s implementation and B’s test, then reviewed the three files together. https://github.com/Fanzzzd/repo-wizard

**Reply** · [Review](assets/review.png)

B’s test catches a key that changes between HTTP attempts. It misses queue redelivery. Call the worker twice with the same event to expose that case.

https://github.com/Fanzzzd/repo-wizard

**Optional separate CLI post**

Our CLI-only test paired frozen rw v13 with stock Codex on 76 tasks using gpt-6.3-astra medium, one rollout per arm. Solved 62/76 vs 60/76. Verdict TIE_INCONCLUSIVE. The median latency interval crossed the 0.90 ceiling.

https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

## GitHub release

**Repo Wizard [tag] · Compare patches by file**

Compare opens on the first file where the proposed edits differ. Choose a source for each file, review against a snapshot and revert individual changes until you finish.

- Try the webhook sample from a checkout with Node 22+ and pnpm 10+. Run `pnpm install` and `pnpm web:dev --open "?demo=1"`. The sample simulates writes in memory.
- Start in **Task**, choose files in **Compare** (formerly Patch Arena), then open **Review**. **Related files** now groups the dependency map and repository signals.
- Choose the desktop app for interactive review. Desktop launcher `repowizard` opens a folder. Download the separate `rw` archive to run headless tasks. Check the archive against the adjacent `.sha256` and extracted files against the enclosed `SHA256SUMS.txt`.

Use trusted local agents. Compare declines ACP writes and terminal access, but executables retain OS permissions. Providers can receive code and bill for each run. Review applies files individually. Finish removes the backup. Run & Verify temporarily writes edits and executes your command. Checks can have lasting side effects. Retest mixed selections.

Windows desktop builds require WebView2. See [platform prerequisites](https://github.com/Fanzzzd/repo-wizard/blob/main/CONTRIBUTING.md#prerequisites) if building from source.

The [historical CLI evaluation](https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md) covers the frozen v13 solver. This release has no new benchmark results.

https://github.com/Fanzzzd/repo-wizard

## V2EX · 分享创造

**写了个补丁对比工具，代码选 A，测试选 B**

同一个 webhook 超时后，两份补丁都会重试。区别在于，一份每次调用 deliver() 都生成新 UUID，另一份沿用事件 ID。队列把同一条消息重新投过来，差别就出来了。

我把这个例子做进了 Repo Wizard。并排看两个助手准备写进同一个文件的代码，逐个文件挑版本，再对照本地快照审一遍。测试我选了 B，它会检查两次请求的幂等键是否相同。重新投递的情况还得单独测。

在仓库根目录依次运行 `pnpm install` 和 `pnpm web:dev --open "?demo=1"` 就能试。示例在内存里跑。桌面端连接本机 ACP 助手，两个助手会各自调用模型。只读约定不能限制本地程序的系统权限，混选后也要自己跑回归。

https://github.com/Fanzzzd/repo-wizard

## 小红书

**两个助手改同一个 bug，我各留了一个文件**

看第 6 行。A 沿用事件 ID，B 每次进入函数都会生成一个新键。两次 HTTP 请求可以共用这个键，队列重新投递就不行了。实现选 A，测试选 B。最后再补一条用同一事件调用两次的测试。图里是 Repo Wizard 的内置示例。

https://github.com/Fanzzzd/repo-wizard

## 微信 / 公众号

**重试通过了，为什么重复投递还会出错？**

在这个示例里，把同一条事件交给 worker 两次。两份补丁都通过了重试测试，只有一份沿用了第一次的幂等键。

假设接收方已经处理了请求，网关却返回 504。worker 重试一次，收到成功响应。要是它还没来得及确认消息就重启了，队列可能把同一条消息再投递一次。接收方靠幂等键识别同一事件，第二次投递用的键就很重要。

打开 Repo Wizard 的内置示例，比较 `deliver.js` 第 6 行。A 写的是 `const key = event.id;`，B 写的是 `const key = crypto.randomUUID();`。两行都在重试循环之前，所以同一次调用里的两次 HTTP 请求用的是同一个键。再次调用 `deliver()` 时，只有 A 还能拿到原来的键。

测试我选了 B 的 `deliver.test.js`。它模拟第一次请求收到 504、第二次收到 204，检查请求发了两次、键有值且两次相同。要测队列重新投递，还得再做一步。示例里的探针在同一进程里用同一事件调用两次 `deliver()`，比较两次调用发出的键。这不用真的重启进程。

在 `deliver.js` 上选 A，测试选 B，再带上两边相同的 `retry.js`。点 **Review 3 files**，就能逐个对照快照看改动。页面写着 **No checks run**，混选后要重新跑项目测试。

示例只在内存中模拟写入。桌面端会把代码发给配置的服务商，两个助手可能分别计费。只读请求是协议约定，本地程序仍有系统权限，只连接可信助手。审查时可逐个文件应用和回退，结束审查后备份会删除。单助手的 **Run & Verify** 会临时写文件，检查命令也可能影响仓库以外的内容。

在仓库根目录用 Node 22+ 和 pnpm 10+ 运行示例，无需配置模型。

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

https://github.com/Fanzzzd/repo-wizard

### 朋友圈

同一个 webhook，进程内重试和队列重新投递，测的其实是两件事。用这个例子做了个能逐文件挑补丁的开源工具。

https://github.com/Fanzzzd/repo-wizard

## Maintainer checklist

- Regenerate captures with `uv run scripts/render_oss_assets.py` on macOS after `pnpm install`. Verify the [banner](assets/banner.png) crop against the [full comparison](assets/compare.png) and check that [Review](assets/review.png) shows three pending files and “No checks run”.
- Upload the [English card](assets/social-preview.png) in the repository’s social preview settings. Use it for X and attach Review to the reply.
- Use the [square card](assets/social-preview-zh-square.png) for 朋友圈 and as the 小红书 cover. Follow it with the unaltered comparison crop from the banner and the staged Review screenshot. Keep “No checks run” visible.
- Replace `[tag]` and link only downloads verified in the draft release. Confirm checksums, platform requirements and known issues for that build. Keep the [CLI report](BENCHMARKS.md) separate from the product cards.
