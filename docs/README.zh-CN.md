# Repo Wizard

把两个编程助手的补丁并排看，逐个文件选版本，审完再写入项目。

![示例对比。实现选 A，沿用事件 ID。重试测试选 B。](assets/banner.png)

两份补丁都会重试 webhook。队列再次投递同一事件时，只有 A 还会用原来的幂等键。在仓库根目录用 Node 22+ 和 pnpm 10+ 运行示例，无需配置模型。

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

[打开本地示例](http://localhost:1420/?demo=1) · [下载桌面端](https://github.com/Fanzzzd/repo-wizard/releases) · [rw 命令行](#rw-命令行) · [English](../README.md)

开发服务器运行时，本地示例链接才有效。

## 代码选 A，测试选 B

挑版本时，先看[完整对比图](assets/compare.png)的第 6 行。A 用 `event.id`，B 每次调用 `deliver()` 都用 `crypto.randomUUID()` 生成新键。

在 `deliver.js` 上点 **Use A**，在 `deliver.test.js` 上点 **Use B**。B 会检查两次请求是否沿用了同一个键。再选两边相同的 `retry.js`，点 **Review 3 files**。示例只在内存里模拟应用和回退。

![审查页把快照中的随机键与 A 选用的事件 ID 并排显示，三个文件均待处理。](assets/review.png)

审查页对照快照显示所选改动，尚未运行检查。这条测试只覆盖一次重试。要验证重新投递，还得把同一事件交给 worker 两次。

## 在自己的仓库里使用

[下载桌面端](https://github.com/Fanzzzd/repo-wizard/releases)或[从源码构建](./CONTRIBUTING.zh-CN.md#本地开发)。依次点 **Open repository → Task → Compare → Set up agents**。

通过 Agent Client Protocol（ACP）连接可信的本机助手，例如 `opencode acp`。**Probe** 成功后，选两组不同的服务商和模型组合。同一服务商的两个模型也可以。点 **Run 2 agents** 会把代码发给配置的服务商，两次调用可能分别计费。

也可以在 **Paste responses** 里粘贴回复，用相对路径作 Markdown 标题，下方用围栏代码块放完整文件。只要一份补丁就选 **Single agent → Generate patch**。在 **Related files** 里可以看依赖关系和经常一起修改的文件。

## 什么时候会写文件

| 操作                        | 对文件的影响                                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| Compare                     | 不请求 ACP 写文件或使用终端的权限。                                                            |
| Review                      | 为目标文件建快照，可逐个应用或回退。批量操作中途失败，已写入的改动会保留。结束审查后删除备份。 |
| Single agent → Run & Verify | 自动选取上下文，临时写入改动。检查命令可能在仓库外留下影响。                                   |

只读请求是协议约定，本地进程仍有系统权限。混选后请重新运行项目测试。

<details>
<summary>审查快捷键</summary>

焦点在文件列表或审查控件上时，`j` / `k` 切到下一个或上一个文件，`a` 应用，`r` 回退，`d` 切换对比布局。可在 Settings 关闭字母快捷键。

</details>

## rw 命令行

也可以在终端里用同一套 Rust 工具查看上下文，或运行单个任务并执行检查。

在 [Releases](https://github.com/Fanzzzd/repo-wizard/releases) 找 `rw-<tag>-<target>`。用同目录的 `.sha256` 校验压缩包，解压后用包内的 `SHA256SUMS.txt` 校验文件。

**从源码构建**

```sh
cargo build --manifest-path src-tauri/Cargo.toml --locked --release --no-default-features --bin rw
```

默认生成 `src-tauri/target/release/rw`（Windows 为 `rw.exe`）。直接用该路径，或把所在目录加入 `PATH`。

**离线检查**

```sh
rw doctor --json
rw pack "Where are review snapshots checked?" --repo . --budget 4800
```

**调用模型**

先安装 OpenCode 并登录。确认助手和检查命令可信，服务商可能对模型调用收费。`--dry-run` 请求回滚受跟踪的改动，仍会执行命令、临时写文件，其他影响可能保留。

```sh
rw run "Add a regression test for review ordering" --repo . --verify "pnpm test:ui" --max-turns 2 --dry-run
```

参见 [`rw run --help` 和其他模式](./BENCHMARKS.md#cli-modes)。只在可信容器里使用 `--terminal-mode`。

## 命令行评测

我们用 `gpt-6.3-astra`（medium）对冻结版 `rw v13` 命令行的 `--terminal-mode` 和原版 Codex 做了 76 道配对测试，每题每方各跑一次。两者分别解出 62 道和 60 道。`rw` 的总 token 用量少 59.4%，按报告所列 API 费率估算的费用低 33.4%，P90 耗时短 27.0%。其中 30 个 Python 盲测仓库与开发集没有重叠，双方各解出 22 道。这个子集的 token 用量少 62.2%，估算费用低 34.4%。

由于全量任务的中位耗时比值 95% 置信区间上限（1.048）超过 0.90 门槛，评分器给出 `TIE_INCONCLUSIVE`。这次自测只覆盖命令行。[查看数据、置信区间和敏感性分析](./BENCHMARKS.md)。

## 参与开发

项目使用 Tauri v2、Rust、TypeScript、Effect UI 和按需加载的 Monaco 差异编辑器。

[贡献指南](./CONTRIBUTING.zh-CN.md) · [安全政策](../SECURITY.md) · [Apache-2.0](../LICENSE)
