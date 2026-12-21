<p align="center">
  <img src="assets/banner.png" alt="Repo Wizard，一种新的编程 harness。说出你要改什么，它读代码、动手改、跑检查，满意就收下，不满意就撤销。有桌面应用、终端界面和命令行三种用法。图中的桌面窗口是内置示例的一次录制运行，前面的终端窗口是 rw tui 在同一个示例上的画面。">
</p>

<p align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases">下载桌面版</a> ·
  <a href="#试用示例">试用示例</a> ·
  <a href="#rw-tui">rw tui</a> ·
  <a href="#rw-命令行">rw 命令行</a> ·
  <a href="../README.md">English</a>
</p>

# Repo Wizard

Repo Wizard 是给编程 agent 用的 harness。你用大白话说要改什么，harness 挑出 agent 需要读的文件，agent 动手改，harness 再跑一遍你项目自己的检查。最后只有一个结果和两个按钮：收下，或者撤销。它直接用你已有的 agent（opencode、Claude、Codex、Gemini、Goose），有桌面应用、终端界面（`rw tui`）和命令行（`rw run`）三种用法。

检查通过只说明你的检查通过了，不代表改动一定正确，所以 diff 一键可看。

[下载 macOS、Windows 或 Linux 桌面版](https://github.com/Fanzzzd/repo-wizard/releases)。截图来自当前源码。如果发布版还没有你想用的功能，可以[从源码构建](CONTRIBUTING.zh-CN.md#本地开发)。

![任务"10% off orders over $100"的任务页。四个步骤依次是 Read 4 files、Edit 2 files、Check passed 和 Result Ready。结果卡片写着 Recorded run: the change passed the check，下面是 Simulate accept、Discard 和 View diff 三个按钮。顶栏标着 Sample · recorded。左栏列出 shop-app 项目下的三个任务。](assets/workspace.png)

桌面应用里的内置示例。这是一次录制的运行，浏览器示例里不会执行任何东西。

## 一个任务怎么跑

1. **说出要改什么**　在任务页写下目标，点 **Run**（`⌘↵`）。目标下方的一行字会先说明这次运行要做什么。
2. **Read**　harness 挑出 agent 需要读的文件，按 token 预算装进上下文，有的发全文，有的只发函数签名。
3. **Edit**　agent 通过 Agent Client Protocol（ACP）给出改动。
4. **Check**　harness 把改动临时写进你的目录，跑你的检查命令，再把文件放回原样。打开 **Try again once if the check fails** 后，检查失败会交回 agent 再试一次。
5. **Result**　一张卡片写明结果。**Accept** 写入改动，**Discard** 丢弃改动。写入之后，**Undo** 把写过的文件原样放回，**Done** 删除撤销用的备份。

每种结果对应一句固定的话，没有哪一句会说改动是对的。

| 卡片上的话 | 发生了什么 | 你可以做什么 |
| --- | --- | --- |
| The change passed your check. | 检查命令在这份改动上跑过，退出码为 0。 | **Accept**、**Discard**、**View diff** |
| Ready, not checked. | 没有跑检查：没找到检查命令，或者检查被关掉了。 | **View diff**、**Accept without a check**、**Check now** |
| The check still fails after 2 tries. | 检查跑了，没有通过。卡片上有输出的前几行。 | **View diff**、**Run again**、**Discard** |
| Files changed since the check. | 检查之后文件又变了，原来的结论已经对不上磁盘上的内容。 | **Check again** |
| 2 files written to main. | Accept 已经写入文件，撤销用的备份还在。 | **Done**、**Undo**、**Check again** |
| No change was made. | agent 没有给出改动。 | **Edit goal** |
| The run stopped. | agent 或 harness 出错，原因写在同一行。 | **Run again** |

只有在本机真正跑过并且通过的检查才会显示绿色标记。没跑过检查的改动不会显示。

## 桌面应用

- **任务页**　一个任务一页：目标、四个步骤（Read、Edit、Check、Result）和一张结果卡片，不用翻聊天记录。**Run** 旁边的箭头里有 **Ask a question (no edits)**，只问代码、不改文件。
- **Change…**　agent、模型、检查命令、**Run the check** 和 **Try again once if the check fails** 都在这一个浮层里。
- **View diff**　用 Monaco 对照你的文件逐个查看改动。按 `Esc` 或点 **Back to task** 返回。**Run check** 执行检查命令，退出码显示在 **Check** 标签页。只有改动没跑过检查或检查失败时，才会出现 **Accept anyway**。
- **Files**　右栏默认收起。改代码的任务会在这里列出 **Read by the harness** 和 **Changed** 两组文件，点文件名可以预览。
- **Terminal**　任务下方的停靠面板，有 **Shell** 和 **Check** 两个标签页。点顶栏的 **Terminal**，或按 `` Ctrl+` ``、`⌘J` 打开。在 shell 里按回车，或者目录里有文件变动，已完成的检查都会被标为过期。
- **任务列表**　左栏列出一个项目下的任务。点 **+** 在当前目录新建任务。点分支图标 **New task in a worktree**，任务会有自己的分支和目录。一个目录里已有任务在运行或等你决定时，同目录的另一个任务不能开始，任务页会指出是哪个任务占着目录，并给出 **Open that task**。任务完成后可以在它那一行收起、置顶或归档，筛选图标可以缩小列表。

用 `⌘P` 找文件，`⌘K` 打开命令面板。Windows 和 Linux 上把 ⌘ 换成 Ctrl。在 diff 视图里，`j` / `k` 切换文件，`a` 应用当前文件，`r` 回退，`d` 切换并排和行内视图。可在 Settings 关闭字母快捷键。

## 试用示例

准备好 Node 22+ 和 pnpm 10+，在仓库根目录运行以下命令。

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

开发服务器运行时，点这里[打开本地示例](http://localhost:1420/?demo=1)。项目是 `samples/shop-app`，一个只有一条定价规则的小购物车。任务 **10% off orders over $100** 打开就是结果页。先点 **Simulate accept**，再点 **Simulate undo**，看后面两步。**View diff** 打开两个改过的文件，里面的 **Simulate apply file** 和 **Simulate revert file** 一次只处理一个文件。

顶栏写着 **Sample · recorded**。浏览器回放的是真实 `rw` 程序录在 `samples/shop-app/run.json` 里的一次运行，不会运行 agent，不会跑检查，也不会写文件。点 **Run** 和 **Check again** 时会如实说明。终端面板打开后只是一个空框，因为终端只在桌面应用里运行。

## rw tui

同一套流程，在终端里完成。`rw tui` 包含在 `rw` 程序里。一个终端就是一个会话，和 Codex、Claude Code、OpenCode 一样。在哪个目录启动，就在那个目录和它当前的分支上工作。要开第二个会话，再开一个终端（`rw tui --repo ../另一个工作树`）。多任务、多工作树并排管理放在桌面应用里。

![终端画面，只有一栏。顶部一行是 Repo Wizard、shop-app · main、check npm test 和 SAMPLE · sample-agent。下面依次是目标，Read 4 files、Edit 2 files、Check passed 和 Ready 四个步骤，以及一张写着 The change passed your check 的卡片，下面标着 Enter Accept 和 u Discard。最底下一行是 Sample project. Prepared change, no AI call.](assets/tui.png)

由 `rw tui --demo` 在内置示例项目上的画面渲染而成。agent 这一步回放的是准备好的改动，检查（`npm test`）是真实执行的。

```sh
rw tui --demo
rw tui --repo . --verify "pnpm test:ui"
```

`--demo` 会把示例复制到临时目录，跑检查需要 Node。不加这个参数时，`rw tui` 在你的仓库里工作，使用找到的第一个本机 agent，也可以用 `--agent` 指定。

在 `›` 提示符后输入目标，按回车。出结果后，`Enter` 收下，`u` 丢弃。收下之后，`u` 撤销，`Enter` 完成，这一轮收成一行记录，提示符可以直接输入下一个目标。`d` 看 diff，`f` 列出 harness 读过和改过的文件。检查失败或没跑检查时，`a` 会先确认一次再收下。`t` 打开你的 shell，`?` 列出全部按键，`q` 退出。在提示符下，`/diff`、`/files`、`/check`、`/undo`、`/clear`、`/shell`、`/help`、`/quit` 做同样的事，`Ctrl+J` 或 `Shift+Enter` 换行，连按两次 `Ctrl+C` 或按 `Ctrl+D` 退出。`/undo` 在下一次运行开始前有效。在交互式终端里只输入 `rw` 也会打开 `rw tui`。`rw tui` 需要真正的终端，脚本里请用 `rw run`。

## 连接编程 agent

在桌面应用里打开仓库。agent 尚未连接时，运行按钮显示 **Connect** 加 agent 名称，例如 **Connect Claude Code**，点一下即可列出它的模型。在 **Change…** 里点 **Set up**，可以添加可信的 Agent Client Protocol（ACP）命令，例如 `opencode acp`，也可以更换默认 agent。

选择或连接服务商时可能会启动本地程序，程序仍拥有操作系统赋予的权限。服务商可能收到代码，并对每次调用收费。Git 工作树能隔离文件，无法限制命令的执行权限。

检查命令在你的目录里执行，执行时改动已经写入，结束后文件会放回原样。请只用可信的命令。命令可能在仓库外留下影响，盯着这个目录的开发服务器也会看到文件变了又变回去。

收下之前请先提交代码。**Accept** 要么写入全部文件，要么一个都不写：只要有一个文件写入失败，已经写入的文件会放回原样，卡片上会写明原因。**Done** 会删除撤销用的备份。

手动 **Copy & Paste** 模式默认关闭，可在 **Settings → Legacy** 中开启。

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

下面的数字测的是终端模式下的 `rw` 命令行。桌面应用和 `rw tui` 走单次闭环，没有做过基准测试。

我们用 `gpt-6.3-astra`（medium）对冻结版 `rw v13` 命令行的 `--terminal-mode` 和原版 Codex 做了 76 道配对测试，每题每方各跑一次。两者分别解出 62 道和 60 道。`rw` 的总 token 用量少 59.4%，按报告所列 API 费率估算的费用低 33.4%，P90 耗时短 27.0%。其中 30 个 Python 盲测仓库与开发集没有重叠，双方各解出 22 道。这个子集的 token 用量少 62.2%，估算费用低 34.4%。

由于全量任务的中位耗时比值 95% 置信区间上限（1.048）超过 0.90 门槛，评分器给出 `TIE_INCONCLUSIVE`。这次自测只覆盖命令行。[查看数据、置信区间和敏感性分析](./BENCHMARKS.md)。

## 参与开发

项目使用 Tauri v2、Rust、TypeScript、Effect UI，Monaco 差异视图和 xterm.js 终端都按需加载。`rw tui` 用 ratatui 实现。

[贡献指南](./CONTRIBUTING.zh-CN.md) · [安全政策](../SECURITY.md) · [Apache-2.0](../LICENSE)
