<p align="center">
  <img src="assets/banner.png" alt="Repo Wizard 桌面工作区。直接运行编程助手，并排比较补丁，逐个文件审查改动。">
</p>

<p align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases">下载桌面版</a> ·
  <a href="#试用工作区">试用示例</a> ·
  <a href="#rw-命令行">rw 命令行</a> ·
  <a href="../README.md">English</a>
</p>

# Repo Wizard

Repo Wizard 通过 Agent Client Protocol（ACP）直接连接本机的编程助手。你可以让一个助手改代码、跑测试，也可以把同一项任务交给多个助手，并排看它们的补丁。喜欢 A 的实现、B 的测试，就各选一个文件，再对照本地快照审查这组改动。

[下载 macOS、Windows 或 Linux 桌面版](https://github.com/Fanzzzd/repo-wizard/releases)。截图来自当前源码。如果发布版还没有你想用的功能，可以[从源码构建](CONTRIBUTING.zh-CN.md#本地开发)。

![左侧是文件树和已选文件的 token 估算，中间是 Monaco 源码预览，右侧的 Compare 面板展示两份预先准备好的示例方案。](assets/workspace.png)

## 连接编程助手

打开仓库，在右侧选择 **Agent** 或 **Compare**。点 **Set up agents**，选择可信的 ACP 命令，例如 `opencode acp`，再点 **Probe** 查看可用模型。选择或探测服务商时可能会启动本地程序，程序仍拥有操作系统赋予的权限。服务商可能收到代码，并对每次调用收费。

点文件名看源码，勾选后把文件加入任务。点 **Full** 可切换为 **Outline**，只发送代码大纲，节省 token。**Related files** 可以查当前文件引用了谁、又被谁引用。**Signals** 会结合依赖关系和可用的 Git 历史推荐任务。在 **Meta prompts → Manage** 中可以加入通用规则或 Git 差异。

### 运行一个助手

在 **Agent** 里，读代码、问问题用 **Q&A**，改代码用 **Edit**。关闭自动检查后，点 **Run agent** 会把任务和所选文件交给助手。收到补丁后会自动进入审查。

打开 **Auto-verify** 并设置检查命令后，**Run & Verify** 会自行选取上下文，临时写入改动并执行命令。轮数设为 2 时，检查失败后可以再尝试修复一次。请先确认命令可信，检查可能在仓库外留下影响。

### 在 Patch Arena 比较多个助手的改动

选 **Compare**，配置两到四组不同的服务商和模型组合。以两个助手为例，点 **Run 2 agents** 就能把同一份任务和上下文发给双方。比较时不会请求 ACP 写文件或使用终端的权限。等补丁返回后，在 **Patch Arena** 逐个文件挑选版本。

## 试用工作区

想先看看怎么挑补丁，可以用 Node 22+ 和 pnpm 10+ 在仓库根目录运行以下命令。

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

开发服务器运行时，点这里[打开本地示例](http://localhost:1420/?demo=1)。点 **Open Patch Arena** 就能比较两份预先准备好的补丁。示例只在内存里模拟应用和回退，不调用模型。运行真实助手请用桌面端。

两份方案都能在 webhook 收到 504 后重试。区别在第 6 行。A 用事件 ID，B 每次调用函数时生成一个新 UUID。同一次调用里的重试都能复用原来的键，但队列再次投递同一事件时，只有 A 能沿用上次的键。

![在 Patch Arena 中，发送逻辑选 A，测试选 B，重试策略采用两边相同的版本。](assets/compare.png)

在 `deliver.js` 上选 **Use A**，在 `deliver.test.js` 上选 **Use B**，再给 `retry.js` 选 **Use shared version**。B 的测试会检查两次 HTTP 请求的键是否相同。要覆盖队列重新投递，还得把同一事件交给 `deliver()` 两次。

## 对照本地快照审查

在示例中点 **Review 3 files**。红绿差异显示所选版本相对原文件的改动，字母标记说明版本来自哪份补丁。**No checks run** 表示这组改动还没跑过检查。

![审查页对照快照显示随机键和事件 ID 的差异。三个文件均待处理，尚未执行检查。](assets/review.png)

桌面端点 **Apply file** 就会写入该文件，点 **Revert file** 可恢复快照。批量操作遇错会停止，之前写入的改动会保留。**Finish review** 会删除备份，未应用的文件保持原样。请先提交或备份代码，混选后再跑一次项目测试。示例只模拟这些操作。

焦点在审查控件上时，`j` / `k` 切换文件，`a` 应用，`r` 回退，`d` 切换并排和行内视图。可在 Settings 关闭字母快捷键。

拖动分隔线可以调整面板大小，双击恢复默认布局。用 `⌘P` 找文件，`⌘K` 打开命令面板。Windows 和 Linux 上把 ⌘ 换成 Ctrl。

> 仍习惯用网页对话？可在 **Settings → Legacy** 中单独开启旧版 **Copy & Paste**，默认关闭。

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

项目使用 Tauri v2、Rust、TypeScript、Effect UI 和按需加载的 Monaco 代码和差异视图。

[贡献指南](./CONTRIBUTING.zh-CN.md) · [安全政策](../SECURITY.md) · [Apache-2.0](../LICENSE)
