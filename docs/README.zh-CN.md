<p align="center">
  <img src="assets/banner.png" alt="Repo Wizard 是一种新的编程 harness。没有聊天记录，自己选上下文，并排比较补丁，逐个文件检查改动。">
</p>

<p align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases">下载桌面版</a> ·
  <a href="#试用工作区">试用示例</a> ·
  <a href="#rw-命令行">rw 命令行</a> ·
  <a href="../README.md">English</a>
</p>

# Repo Wizard

Repo Wizard 是一种新的编程 harness，用来驱动本机的编程助手。它没有聊天记录。助手读哪些文件由你勾选，一次运行交回的是补丁。把同一个任务交给两到四个助手，选 A 的实现、B 的测试，对照本地文件快照审查这组改动，确认后再写入。打包上下文、运行单个任务并执行检查，也可以不开界面，用同一套 Rust 引擎的 [`rw` 命令行](#rw-命令行)完成。

[下载 macOS、Windows 或 Linux 桌面版](https://github.com/Fanzzzd/repo-wizard/releases)。截图来自当前源码。如果发布版还没有你想用的功能，可以[从源码构建](CONTRIBUTING.zh-CN.md#本地开发)。

![中间是 webhook 修复的第一轮任务说明、两份准备好的方案和 src/deliver.js 源码，右侧按 token 数列出三个已选文件，左侧在 outbox 项目下列出三个任务，另有一个已收起的任务。](assets/workspace.png)

## 一个任务怎么跑

1. **选上下文**　勾选助手要读的文件。每个文件可以用 **Full** 发全文，也可以用 **Outline** 只发函数签名，token 开销会与预算对照。
2. **运行本机助手**　把任务交给一个助手，或者通过 Agent Client Protocol（ACP）把同一份任务和上下文发给两到四个助手。
3. **比较补丁**　**Patch Arena** 按文件并排列出各份方案，每个文件选一个版本。
4. **对照快照审查**　**Review** 显示所选版本相对原文件的差异。逐个文件应用或回退，再跑检查命令。
5. **或者不开界面**　在终端用 `rw` 打包上下文，或运行单个任务并执行检查。

## 三栏布局

- **中间 · Workbench**　任务说明和当前轮次固定在代码上方。运行按钮下方的一行文字说明这次运行会得到什么，或者还缺什么。运行时，每个助手都有一张卡片，显示执行阶段、耗时、输出和取消按钮。比较补丁用 **Patch Arena**，对照快照审查用 **Review**，都在原处打开，不用翻聊天记录。点 **New round** 开始下一轮，点 **History** 回看各轮的任务说明和结果。
- **右侧 · Files**　点文件名在 Monaco 中预览源码，勾选后可用 **Full** 发送全文，或用 **Outline** 只发函数签名、不发函数体。文件树有 89 种文件和目录图标。**Selected files** 列出每个文件的发送方式和 token 开销，并与预算对照，可按预估 token 数或文件名排序。**Related files** 可查导入关系、调用方和依赖图。并排看差异时，右栏自动收起，点顶栏的 **Files** 即可重新打开。
- **左侧 · Threads**　每个任务是一个 thread。项目名右侧有三个图标。点 **+** 在当前工作树里新建任务。每个任务各自保存草稿和文件选择，但共用磁盘上的文件。如果两项改动需要独立的目录，点分支图标 **New worktree thread**，填入新分支名，也可以指定从哪个分支或提交开始。点筛选图标可以搜索任务，或按状态筛选。

点 **Auto-select** 可以根据任务说明查找相关文件。**Signals** 会结合依赖关系和可用的 Git 历史推荐任务。在 **Attach** 一行可以把 **File tree**、**Git diff** 或 **Terminal** 输出加入提示词，点 **Rules** 管理通用规则。**Format** 决定助手用哪种格式返回改动。

任务列表的每一行有一个状态圆点、分支名和一句简短的状态。任务运行时，时间的位置显示 **Working**。**2 diff** 表示有两个文件需要比较，**3 pending** 表示还有三处改动等你在 **Review** 中确认。后台任务完成或失败后，标题会加粗，圆点变成强调色，打开任务后恢复正常。

任务显示 **Done** 后，点对勾即可把它收进列表底部的 **Settled**。点 **···** 可以置顶（**Pin**）、标为未读（**Mark thread unread**）或归档（**Archive**）。收起和归档都会保留工作树。开始新一轮时，任务会自动回到列表里。筛选图标里还可以只看 **Working**、**Done**、**Settled** 或 **Archived** 的任务。筛选生效时，项目名下方会出现一个标签，点它右侧的叉即可清除。

切回任务时，工作台会恢复任务说明、正在看的文件和已选的补丁。桌面端切换工作树前，请先结束当前审查。删除托管工作树里的最后一个任务时，选 **Keep files on disk** 可以保留工作目录。**Remove worktree** 会移除目录、保留分支。**Force remove** 会丢弃未提交的文件。

## 试用工作区

准备好 Node 22+ 和 pnpm 10+，在仓库根目录运行以下命令。

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

开发服务器运行时，点这里[打开本地示例](http://localhost:1420/?demo=1)。先切到 **Add jitter to 503 backoff**，看看源码和已选文件有什么变化。再切回 **Retry webhook on 504**，点 **Open Patch Arena**。浏览器用两份预先准备好的补丁，在内存里模拟工作树、应用和回退操作，不会调用模型或改动 Git 仓库。

### 实现选 A，测试选 B

两份方案都能在 webhook 收到 504 后重试。看第 6 行，A 用 `event.id`，B 每次调用 `deliver()` 时生成一个新 UUID。同一次调用里的两次 HTTP 请求都能复用原来的幂等键。队列再次投递同一个事件时，只有 A 还能沿用上次的键。

![Patch Arena 用黄色标出两个幂等键的差异。文件标签显示发送逻辑选了 A，测试选了 B，重试策略采用两边相同的版本。](assets/compare.png)

文件标签按 **Different** 和 **Identical** 分组，每个标签显示已选的版本和增删行数。在 `deliver.js` 上选 **Use A**，在 `deliver.test.js` 上选 **Use B**，再给 `retry.js` 选 **Use shared version**。B 的测试检查了两次 HTTP 请求的键是否相同。要覆盖队列重新投递，还得把同一事件交给 `deliver()` 两次，再比较两次发出的键。

### 对照快照审查

点 **Review 3 files**。红绿差异显示所选版本相对原文件的改动。**Selected · A** 表示当前文件选自 A。**No checks run** 表示这组改动还没跑过检查。桌面端点 **Run check**，会在 Terminal 里执行检测到的检查命令，并显示退出状态；没有检测到命令时会直接打开 Terminal。检查结果只对运行时已应用的文件有效，应用所选版本后请再跑一次。

![快照审查页显示随机键被替换成事件 ID。三个文件均待处理，尚未执行检查。](assets/review.png)

使用桌面端前请先提交或备份代码。点 **Apply file** 会立即写入文件，点 **Revert file** 可恢复该文件的快照。批量操作遇错会停止，之前写入的改动会保留。**Finish review** 会删除备份，保留已应用的改动，未应用的文件保持原样。混选后记得再跑一次项目测试。

## 连接编程助手

在桌面端打开仓库。助手尚未连接时，运行按钮显示 **Connect** 加助手名称，例如 **Connect Claude Code**，点一下即可列出它的模型。点 **Set up** 可以添加可信的 Agent Client Protocol（ACP）命令，例如 `opencode acp`，也可以更换默认助手。选择或连接服务商时可能会启动本地程序，程序仍拥有操作系统赋予的权限。服务商可能收到代码，并对每次调用收费。Git 工作树能隔离文件，无法限制命令的执行权限。

- **Agent**　读代码、问问题用 **Q&A**，改代码用 **Edit**。关闭自动检查后，点 **Generate patch** 会把任务和所选文件交给助手。收到补丁后会自动进入审查。
- **Run & Verify**　打开 **Auto-verify** 并设置可信的检查命令。这个模式会自行选取上下文，临时写入改动并执行命令。把 **Turns** 设为 2，检查失败后可再尝试修复一次。命令可能在仓库外留下影响。
- **Compare**　配置两到四组不同的服务商和模型组合。以两个助手为例，点 **Run 2 agents** 就能把同一份任务和上下文发给双方。比较时会拒绝 ACP 的文件写入和终端访问请求。收到补丁后，在 Patch Arena 逐个文件挑选版本。

手动 **Copy & Paste** 模式默认关闭，可在 **Settings → Legacy** 中开启。

### 快捷键

拖动分隔线可以调整面板大小，双击恢复默认布局。用 `⌘P` 找文件，`⌘K` 打开命令面板。Windows 和 Linux 上把 ⌘ 换成 Ctrl。焦点在审查控件上时，`j` / `k` 切换文件，`a` 应用，`r` 回退，`d` 切换并排和行内视图。可在 Settings 关闭字母快捷键。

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
