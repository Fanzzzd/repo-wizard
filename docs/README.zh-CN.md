<p align="center">
  <img src="assets/banner.png" alt="Repo Wizard。桌面示例在内存中回放 shop-app 的三步录制。rw tui 按脚本改三次，每次都在全新副本里实际运行 npm test。">
</p>

<p align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases">下载桌面版</a> ·
  <a href="#试用示例">试用示例</a> ·
  <a href="#rw-tui">rw tui</a> ·
  <a href="#rw-命令行">rw 命令行</a> ·
  <a href="../README.md">English</a>
</p>

# Repo Wizard

**一种新的编程 harness。** agent 在你目录的私有副本里改，检查在另一份全新的副本里跑。你点收下之前，目录不变。结论只看检查实际做了什么。

你用大白话说要改什么。Repo Wizard 复制你的目录，让 agent 带着它自己的工具在这份副本里工作，取出改动，再到另一份 agent 没碰过的副本里对这份改动跑你的检查命令。当前页用一句固定的话写明结果，依据只有退出码、解析出的检查输出、diff 和目录指纹，agent 说的话不影响结论。**Accept** 写入改动，要么全部文件，要么一个都不写。**Undo write** 把文件按原来的字节放回。桌面应用、终端界面（`rw tui`）和命令行（`rw run`）用的是同一个引擎。

检查通过只说明你的检查通过了，不能当作改动正确的证明，所以 diff 一键可看。试跑副本不是沙箱：agent、setup 命令和检查都以你的系统权限运行，可能影响目录之外的东西，Undo 撤不回这些影响。详见[信任与限制](#信任与限制)。

[下载桌面版](https://github.com/Fanzzzd/repo-wizard/releases)。Repo Wizard 2.0 支持 **macOS 和 Linux**。检查命令需要 Unix shell，因此 Windows 版停留在 **1.16.3**。

截图来自当前源码。如果发布版还没有你想用的功能，可以[从源码构建](CONTRIBUTING.zh-CN.md#本地开发)。

![桌面示例在内存中回放三步。折扣、上限、礼品卡例外依次列出。9 个测试通过，4 个文件待写入，最后一步改了其中 2 个。](assets/workspace.png)

桌面示例在内存中回放录下的三步。检查结果来自 `rw`，浏览器不启动 agent，不执行检查，也不写文件。

## 一个任务怎么跑

1. **说出要改什么**　在任务页写下目标。运行之前，任务页会写明 agent、检查命令、尝试次数，以及你设置的 setup 命令。它们在 agent 启动前就定下来，agent 和改动都换不掉。然后点 **Run**（`⌘↵`）。
2. **Copy**　harness 按目录当前的样子做一份私有副本：当前提交，加上已暂存、未暂存和未被 Git 忽略的未跟踪文件。检查通常要用的被忽略依赖目录（`node_modules`、`.venv`、`target` 等）会克隆进副本，文件系统支持时用写时复制。副本放在你的目录之外，位于 `~/.repo-wizard/state` 下权限为 0700 的目录里。
3. **Agent**　agent 通过 Agent Client Protocol（ACP）在这份副本里运行，不会在你的目录里启动。
4. **Check**　harness 取出改动，应用到另一份没有 agent 进程用过的全新副本上。设置了 setup 命令就先在那里跑它，再跑你的检查。打开 **Try again once if the check fails** 后，检查失败会交回 agent 再试一次。
5. **审阅**　读完结论，可以查看文件或直接输入下一条要求。**Accept** 把当前改动写入目录。**Undo write** 恢复写入前的内容和权限。

从 Run 到 Accept，Repo Wizard 不往你的目录里写任何东西。运行期间或之后目录有变化，不管是谁改的，结果都会变成 `stale`，并列出变化的路径。

### 结论表

每个结果都是下面 12 种状态之一。桌面应用、`rw tui` 和 `rw run` 用同样的 id 和同样的句子。只有 `passed` 显示绿色标记。

| Id | 卡片上的话 | 什么时候 | 绿色 | 你可以做什么 |
| --- | --- | --- | --- | --- |
| `passed` | The check passed in a fresh copy. | 检查在全新副本里对这份改动跑过，退出码为 0。改动没有动受保护路径，你的目录也没有变化。自动识别出的测试命令必须报告至少执行了一个测试。你自己输入的命令按退出码判定，除非输出是可识别的"零测试"摘要。 | 是 | **Accept N files**、**View diff** |
| `passed_protected` | The check passed with protected edits to `<paths>`. | 条件同 `passed`，但改动动了原本就存在的测试文件或检查配置。卡片会列出这些文件。 | 否 | **View diff**、**Accept anyway** |
| `no_tests_ran` | The check finished without running any tests. | 检查退出码为 0，可识别的摘要显示执行了 0 个测试。跳过、取消选择和被过滤的测试都算 0。 | 否 | **View diff**、**Accept anyway** |
| `non_test_check` | The `<class>` finished without confirming any tests ran. | 自动识别出的命令退出码为 0，但它是类型检查、构建、lint 或语法检查，或者输出里没有可识别的测试摘要。`<class>` 是证据类别。 | 否 | **View diff**、**Accept anyway** |
| `not_checked` | No check ran. | 没找到检查命令，或者检查被关掉了。 | 否 | **View diff**、**Accept anyway** |
| `check_failed` | The check failed. | 用完设定的尝试次数后，检查的退出码仍不为 0。卡片上有输出的前几行。 | 否 | **View diff**、**Accept anyway** |
| `check_not_run` | The check could not run. `<reason>` | 检查或 setup 命令找不到、不可执行、超时，或者 setup 命令失败。 | 否 | **View diff**、**Accept anyway** |
| `stale` | The folder changed. Review `<paths>` and run again. | 你的目录已经和得出结论时的状态对不上。Accept 不可用，并写明原因。 | 否 | **Run again** |
| `no_change` | The agent made no changes. | agent 结束时没有改任何文件。 | 否 | **Run** |
| `run_stopped` | Run stopped. `<reason>` | agent 或 harness 出错、超时或被取消。 | 否 | **Run again** |
| `refused` | Cannot import this change. `<reason>` | 改动里有 harness 不会导入的内容。Accept 不可用，并写明原因。见[信任与限制](#信任与限制)。 | 否 | **Run** |
| `applied` | Applied `<n>` files. Undo is available. | Accept 已经写入文件，撤销用的备份还在。只收下部分文件时，句子是 Applied `<n>` files without checking this subset. Undo is available. | 沿用之前 | **View written files**、**Undo write** |

`applied` 沿用它来源结论的标记。改动的一部分从来没有单独检查过，所以不会显示绿色标记。

## 桌面应用

- **起始页**　没有打开目录时，窗口给出 **Open repository** 和最近打开的仓库。
- **步骤列表**　每行有编号、你的原话、当时的结论，以及相对父步骤增删的行数。窄屏点当前行（如 **Step 3 of 3**）展开。目录分界线隔开已写入和待写入的改动。**Back one**（`⌘[`）退回父步骤，最多退到分界线。分叉前可用 **Redo** 恢复。这两个动作都不运行 agent，也不改文件。
- **History**　点 **View** 只读查看历史。点 **Continue from here** 选中同一目录基线上仍可用的步骤。接着输入新要求就会分叉，只有这条父链上的文件和指令会带入新步骤。**Retry differently** 从原父步骤重试。旧分支留在 History，直到你删除任务或选择 **⋯ → Discard pending** 并确认清除全部未写入分支。跨过写入或撤销分界线的旧步骤只读。
- **当前页**　**Check** 引用回执，展开 **Check output** 或 **Receipt** 看详情。**Changed** 依据存储的文件操作，逐个路径列出改过它的步骤。`+`、`~`、`-` 分别表示相对父步骤新增、修改、删除。**Requested** 按顺序列出你的原话和补充，超过 16 KiB 的指令上下文会标出省略条数。**Agent says** 单独展示未经核实的 agent 输出，不影响结论。
- **输入框**　随时可以输入下一条要求，包括写入后。`Enter` 换行，`⌘Enter` 只提交文字，不会写文件。只要有草稿，所有 Accept 入口都会禁用，包括单文件写入，直到发出或清空。运行中点 **Stop and retry** 会停止当前尝试，等待清理完毕，带上补充从干净的父步骤重跑，可能再次计费。点 **Stop** 或按 `Esc` 可取消。**⋯ → Ask a question (no check)** 让 agent 回答一次，不运行检查。
- **Settings**　agent、模型、检查命令、可选的 setup 命令、**Run the check**、**Try again once if the check fails** 和 **Ask me before the agent uses a tool** 都在这一个浮层里。你自己输入的命令按退出码判定，除非可识别的摘要显示实际执行了 0 个测试。每个任务都可以设置 **Agent timeout (s)** 和 **Check timeout (s)**，取值为 1 到 86,400 之间的整数秒。默认每次 agent 尝试限时 900 秒，setup 和检查各限时 600 秒。任务页会显示自定义时限，**Receipt** 记录两项时限。任务运行期间这些设置不能改。
- **信任提示**　一个目录里第一次连接或运行 agent 时，会问 **Run an agent in this folder?**，并写明[信任与限制](#信任与限制)里的限制，同时列出目录和要运行的命令。每个目录只问一次。点 **Not now** 不会启动任何东西。
- **工具请求**　打开 **Ask me before the agent uses a tool** 后，任务页会逐个显示请求，并给出 **Allow once** 和 **Deny**。请求里出现试跑副本之外的路径时，直接拒绝，不再询问。
- **View diff**　点路径打开 Monaco。**Whole change** 对照运行时的目录和所选步骤。**This step** 对照父步骤和所选步骤，包含恢复原值的路径。写入后第一步从更新后的目录开始。点 **Changes** 选文件，**Details** 看哈希和权限，按 `Esc` 返回并保留草稿和焦点。
- **写入**　只有当前步骤的 **Whole change** 能写入。**Accept anyway** 和 **Accept only this file** 都要确认。单独写入的子集没有绿色标记，原完整提案变成只读。两种写入后都可以直接输入下一条要求，以实际写入的文件为起点。只有全量写入才把此前的要求作为已完成的背景带入下一步。**Undo write** 只撤销最近一次写入，先退到目录分界线再确认。外部修改可能让结论过期或阻止撤销。
- **⋯** 里的 **Run check again** 在全新副本中复查当前提案，不新增步骤。停止尝试后仍可返回父步骤。过期时点 **Run again** 会从当前目录重新开始。
- **Files**　右栏默认收起。运行之后列出改过的文件。用旧版提示词复制时，它是文件选择器。
- **Terminal**　任务下方的停靠面板，有 **Shell** 标签页和存放检查输出的 **Check** 标签页。点顶栏的 **Terminal**，或按 `` Ctrl+` ``、`⌘J` 打开。`Shift+Esc` 把焦点移出 shell。窗口关闭时 shell 会话随之结束。
- **任务列表**　左栏列出一个项目下的任务。点 **+** 在当前目录新建任务。**New task in a worktree** 让任务有自己的分支和目录。一个目录同一时间只跑一次试跑。桌面应用正在某个目录里运行、收下或撤销，`rw run` 正在那里工作，或者那里开着一个 `rw tui` 会话时，同目录的第二次运行会被拒绝，并指出占用者。关闭窗口会停止它发起的运行，退出应用时会等几秒让正在进行的试跑停下，目录随之释放，不会留下仍标为运行中的步骤。可以在任务所在的行收起、置顶、归档、重命名或删除任务，筛选图标可以缩小列表。
- **命令与设置**　`⌘K` 打开命令面板：任务、文件、目标模板、agent、模型和主题。`⌘P` 找文件，`⌘O` 打开仓库。**More** 菜单里有 **Settings**、**Task history**（步骤、分支和以前写过的目标）和 **Dark mode**。Settings 里有主题、音效、审查用的字母快捷键、桌面启动器和旧版提示词选项。

Linux 上把 `⌘` 换成 Ctrl。在 diff 视图里，`j` / `k` 切换文件，`d` 切换并排和行内视图。字母键不会往你的目录里写东西。可在 Settings 关闭字母快捷键。
![桌面示例在内存中回放第 3 步。Monaco 对照目录和第 3 步，点 This step 改为对照第 2 步和第 3 步。](assets/diff.png)

桌面示例的内存回放里 **Whole change** 有 4 个文件，**This step** 有 2 个。切换视图不会运行检查。


## 试用示例

准备好 Node 22+ 和 pnpm 10+，在仓库根目录运行以下命令。

```sh
pnpm install
pnpm web:dev --open "?demo=1&state=steps3"
```

[打开三步回放](http://localhost:1420/?demo=1&state=steps3)。可以试 **Back one**、**Redo**、两种 diff 范围、**Accept 4 files** 和 **Undo write**。桌面示例读取 `samples/shop-app/demo_task.json`，按钮只改内存。其他要求需要在桌面应用里连接真实 agent。

要从头回放，打开 `?demo=1&state=draft` 或运行 `rw tui --demo`。提交预填的第一句，再原样输入后两句。

1. `Give customers 10% off when their order is over $100.`
2. `Now also cap discount at $50.`
3. `Actually keep the old behavior for gift cards.`

## rw tui

同一个引擎，在终端里用。`rw tui` 包含在 `rw` 程序里。一个终端就是一个会话，在哪个目录启动，就在那个目录和它当前的分支上工作。要开第二个会话，在另一个目录再开一个终端（`rw tui --repo ../other-worktree`）。

![rw tui --demo 按脚本编辑三步，每步实际运行 npm test。9 个测试通过，4 个文件待写入，最后一步改了其中 2 个。](assets/tui.png)

终端示例在临时项目里按脚本改动，每一步都在全新副本中实际运行 `npm test`，依次执行了 5、7、9 个测试。用 `rw tui --demo --color truecolor --snapshot-json 100x28 --until steps3` 可以截取这个画面。

```sh
rw tui --demo
rw tui --new
rw tui --repo . --verify "pnpm test:ui"
```

`--demo` 会把示例复制到临时目录，跑检查需要 Node。不加这个参数时，`rw tui` 在你的目录里工作，使用找到的第一个已安装的 agent（跳过通过 `npx` 启动的），也可以用 `--agent` 指定。它接受和 `rw run` 相同的 `--verify`、`--no-verify`、`--setup`、`--agent-timeout`、`--check-timeout` 和 `--trust` 参数，检查失败时默认共试两次（`--max-tries 1|2`）。

`rw tui` 恢复当前目录最近的任务。`rw tui --new`、`--goal` 或 `--goal-file` 新建任务。提示符始终可输入，`q`、`t`、`?` 等可打印字符都只输入文字。命令要单行手输，粘贴的命令不会执行，未知命令保留原文。

| 键或命令 | 操作 |
| --- | --- |
| `Enter`、`Ctrl+J`、`Shift+Enter` | 提交文字，运行中会停止并从干净的父步骤重试。空回车无动作。Ctrl+J 和 Shift+Enter 换行。 |
| `↑` / `↓`、`Tab`、`Esc` | 空框上下预览步骤。Tab 补全命令或打开 diff。Esc 返回或停止运行。 |
| `/history`、`/use N`、`/back`、`/redo`、`/retry` | 查看分支、选中可用步骤、后退、恢复或重试指令。 |
| `/diff`、`/diff step`、`/latest` | 查看 Whole change 或 This step。差异页里 `←` / `→` 换文件，`Tab` 切换范围，方向键或 `PgUp` / `PgDn` 滚动，`Esc` 返回。 |
| `/files`、`/output`、`/check` | 列文件、看已有输出或在新副本里重新检查。 |
| `/accept`、`/accept anyway` | 请求写入。非绿色提案用后者。先清空草稿并回到当前步骤，才能请求写入。 |
| `/undo`、`/undo-write`、`/clear` | 在目录分界线撤销最近一次写入，或清除待写步骤和分支。清除会保留撤销备份。 |
| `Ctrl+P`、`y`、`n` | 查看工具权限请求。确认时要新按一次 `y`，`n`、`Esc` 和 `Enter` 取消。粘贴和连发不能确认。 |
| `/shell`、`/help`、`//` | 在实际目录打开 shell、列出命令，或输入以斜杠开头的指令。 |
| `Ctrl+U`、`Ctrl+C`、`Ctrl+D`、`/quit`、`/exit` | 清草稿。Ctrl+C 停止或清空，连按两次退出。最后三项都能退出。 |

最小尺寸是 60 x 16。终端更小时，屏幕只显示 `Resize to at least 60 x 16.`。

设置 `NO_COLOR=1` 或传入 `--color never` 可以关闭颜色。`--ascii` 会把框线字符和符号替换为 ASCII 字符。要同时关闭颜色并使用 ASCII，运行 `rw tui --ascii --color never`。

在交互式终端里只输入 `rw` 也会打开 `rw tui`。`rw tui` 需要真正的终端，脚本里请用 `rw run`。会话进行中终端消失时，`rw tui` 会停止 agent 和检查、删除试跑副本、记录 `run_stopped`、释放目录，并以 129 退出。

## 连接编程 agent

在桌面应用里打开仓库。agent 尚未连接时，运行按钮显示 **Connect** 加 agent 名称，例如 **Connect OpenCode ACP**。首次连接需要先确认信任提示。随后 Connect 在空的私有目录里启动 agent，列出可用模型。在 **Settings** 里点 **Set up**，可以添加任意 Agent Client Protocol（ACP）命令，例如 `opencode acp`，也可以更换默认 agent。

Repo Wizard 会在本机查找这些 ACP 启动命令：OpenCode、Claude Agent、Codex、Gemini CLI 和 Goose。`rw doctor` 会列出找到了哪些。每个 agent 都是独立的程序。本仓库的自动化测试用一个桩 ACP agent 驱动引擎，没有运行这些产品。

查找 agent 时只检查文件，不会启动程序。你确认信任目录后，**Connect** 才会在空的私有目录中启动 agent，获取模型列表。连接和运行都使用你的系统权限。agent 用的是它自己的工具。它的服务商可能收到代码，也可能按次收费。

手动的 **Legacy prompt copy** 默认关闭，可在 **Settings → Legacy** 中开启。它把提示词复制到剪贴板，供聊天窗口使用，不会运行任何东西，也不做检查。

## rw 命令行

`rw run` 用同一个引擎跑一个任务，并按结果返回不同的退出码。

在 [Releases](https://github.com/Fanzzzd/repo-wizard/releases) 找 `rw-<tag>-<target>`。用同目录的 `.sha256` 校验压缩包，解压后用包内的 `SHA256SUMS.txt` 校验文件。

**从源码构建**

```sh
cargo build --manifest-path src-tauri/Cargo.toml --locked --release --no-default-features --bin rw
```

默认生成 `src-tauri/target/release/rw`。直接用该路径，或把所在目录加入 `PATH`。

**离线检查**

```sh
rw doctor --json
rw pack "Where are review snapshots checked?" --repo . --budget 4800
```

`rw doctor` 是只读的：`rw` 版本、Git、仓库状态和找到的 ACP agent。`rw pack` 打印它会为一条提示词挑选的文件。它是查看用的工具，不参与试跑。

**跑一个任务**

```sh
rw run "Add a regression test for cart totals" --repo . --verify "npm test" --trust
rw run "Add a regression test for cart totals" --repo . --verify "npm test" --apply
rw undo --repo .
```

| 参数 | 作用 |
| --- | --- |
| `--agent NAME\|PATH`、`--model ID` | 选择 agent 和它的模型。默认 agent 是 `opencode`。给路径时运行本地的 ACP 可执行文件。 |
| `--verify CMD` | 指定检查命令。不指定时由 harness 自动识别。`--no-verify` 关闭检查，结果是 `not_checked`。 |
| `--setup CMD` | 每次检查前，在全新副本里先跑 setup 命令。需要检测到检查命令或指定 `--verify CMD`。应用改动之后，需要你自己在目录里再跑一次。 |
| `--max-tries N` | 检查失败时的尝试次数，默认 1。 |
| `--agent-timeout S`、`--check-timeout S` | 默认 agent 900 秒，每次 setup 或检查 600 秒。agent 超时得到 `run_stopped`，检查或 setup 超时得到 `check_not_run`。 |
| `--trust` | 记录对这个目录的信任确认。没有记录时，`rw run` 不启动 agent，退出码为 14。 |
| `--json` | 把回执以 JSON 打印到 stdout。诊断信息写到 stderr。 |
| `--apply` | 结果是 `passed` 时写入改动。不加这个参数，`rw run` 不往你的目录里写任何东西。 |
| `--apply-anyway` | 结果不是绿色时也写入改动。 |

`rw undo [--repo DIR] [--trial ID]` 恢复最近一次已写入的试跑，或你指定的那一次。超过 10 MiB 的文件不会导入。

| 退出码 | 结果 |
| --- | --- |
| 0 | `passed` |
| 2 | 用法错误 |
| 10 | `check_failed` |
| 11 | 产生了改动，但结果不是绿色 |
| 12 | `no_change` |
| 13 | `stale` 或 `refused` |
| 14 | 目录锁或信任确认被拒绝 |
| 15 | `run_stopped` |
| 130 | SIGINT |

每个结果都有一份 JSON 回执：运行 id、结论 id 和句子、基准提交和指纹、`diff_sha256`、每个文件操作及其 `before_sha256` 和 `after_sha256`、检查命令及其来源（`pinned`、`detected` 或 `none`）、证据类别、退出码、执行的测试数、setup 命令、受保护路径上的改动、尝试次数、agent id、`env`、时间戳和 `rw` 版本。应用失败时，`apply_status` 为 `refused`，`apply_error` 给出原因，`applied` 和 `green` 均为 false。回执保留检查证据。`rw run --apply` 无法再次询问，写入失败即结束本次运行：结论变为 `refused`，退出码为 13，`prior_verdict` 保留检查得出的结果。桌面应用和 `rw tui` 会保留该结果并写明原因，排除原因后可以再次 Accept。回执和撤销用的备份存在 `~/.repo-wizard/state` 下。设置 `RW_STATE_DIR` 可以换位置，但必须在你的目录之外。

`rw run --responses-url` 以及配套的参数（`--hybrid`、`--terminal-mode`、`--dry-run`、`--max-turns`）是只用于可信容器的评测模式。它们走另一套流程，见 [`rw run` 的各种模式](./BENCHMARKS.md#cli-modes)。不属于所选模式的参数会被拒绝，退出码为 2。

## 检查命令怎么选

你没有指定命令时，harness 取下表中第一个和你的目录匹配的行。

| 顺序 | 目录里的标志 | 命令 | 证据类别 |
| --- | --- | --- | --- |
| 1 | `Cargo.toml` | `cargo test` | tests |
| 2 | `src-tauri/Cargo.toml` | `cargo test --manifest-path src-tauri/Cargo.toml` | tests |
| 3 | `package.json` 有 `test` 脚本，且有 `pnpm-lock.yaml` | `pnpm test` | tests |
| 4 | 同上，且有 `yarn.lock` | `yarn test` | tests |
| 5 | 同上，且有 `bun.lock` 或 `bun.lockb` | `bun run test` | tests |
| 6 | 同上，其他锁文件或没有锁文件 | `npm test` | tests |
| 7 | `pytest.ini`，`pyproject.toml` 里的 `[tool.pytest.ini_options]`，或 `tests/test_*.py` 里有顶层 `def test_` 函数 | 有 `.venv` 时用 `.venv/bin/python -m pytest`，有 `uv.lock` 时用 `uv run pytest`，否则用 `python3 -m pytest` | tests |
| 8 | `tests/test_*.py` 使用 `unittest.TestCase` | `python3 -m unittest discover -s tests` | tests |
| 9 | `go.mod` | `go test ./...` | tests |
| 10 | `gradlew` 加 `build.gradle` 或 `build.gradle.kts` | `./gradlew test` | tests |
| 11 | `pom.xml` | `mvn -q test` | tests |
| 12 | `Makefile` 有 `test:` 目标 | `make test` | tests |
| 13 | `tsconfig.json` | `npx tsc --noEmit` | type check |
| 14 | 以上都没有 | 没有命令，`not_checked` | none |

npm 的占位脚本（`echo "Error: no test specified" && exit 1`）视为没有测试脚本。

自动识别出的测试命令，只有输出里有 harness 读得懂的摘要、并且至少执行了一个测试时才是绿色。它能读 unittest、pytest、cargo、go、node 自带测试运行器、jest、vitest、mocha 和 maven 的摘要。读不懂的输出得到 `non_test_check`。你自己输入的命令，证据类别是 exit code only，除非输出里带有上述摘要之一。

受保护路径指运行前就存在的测试文件和检查配置：`test/`、`tests/`、`__tests__/`、`spec/` 和 `__snapshots__/` 目录，`*.snap`、`test_*.py`、`*_test.py`、`conftest.py`、`*_test.go`、`*_test.rs`、`*.test.{js,jsx,ts,tsx,mjs,cjs}`、`*.spec.{js,jsx,ts,tsx}`、`*Test.java`、`pytest.ini`、`tox.ini`、`jest.config.*`、`vitest.config.*`、`.mocharc.*`、`playwright.config.*`、`package.json` 的 `scripts` 对象，以及检查命令以 `make` 开头时的 `Makefile`。修改、删除或重命名其中任何一个的改动会在卡片上点名，最多得到 `passed_protected`。新增的测试文件不受保护。

## 信任与限制

- **检查通过不是正确性的证明。** `passed` 的意思是：在结论表所列的条件下，你的检查命令在全新副本里对这份改动退出码为 0。检查没有覆盖到的地方，它什么都说明不了。
- **试跑副本不是沙箱。** 副本隔开的是文件，约束不了进程。
- **命令以你的权限运行。** agent、setup 命令和检查都以你的身份运行，带着你的系统权限、环境变量和网络，可以读写目录之外的东西。
- **目录之外的影响不会被撤销。** Accept 和 Undo 只管你目录里属于这份改动的文件。
- **每个目录只问一次信任。** 一个目录里第一次连接或运行 agent 前，需要你确认上面几条：桌面应用和 `rw tui` 里是信任提示，`rw run` 用 `--trust`。确认记录在 `~/.repo-wizard/state/trust.json`。
- **工具请求。** ACP 权限请求里出现试跑副本之外的路径时会被拒绝。其他请求会被允许，打开 **Ask me before the agent uses a tool** 后则交给你决定。这只管得到 agent 主动发来的请求，拦不住不打招呼就动手的 agent。
- **哪些内容不会导入。** Accept 不会写 `.git/` 下的任何东西。指向目录之外的符号链接、特殊文件和超过 10 MiB 的文件会得到 `refused`。带子模块或嵌套仓库的目录，在 agent 启动前就会被拒绝。对 Git 忽略文件的改动会被略过，回执里记录略过的数量。
- **Accept 和 Undo。** Accept 要么写入全部文件，要么一个都不写。只要有一个文件写入失败，已经写入的文件会放回原样，卡片上会写明原因。Accept 之后目录又有变化时，Undo 会被拒绝。
- **一个目录一个会话。** Unix 上目录锁放在 `/tmp/repo-wizard-locks-<uid>` 下，持有它的进程结束时自动释放，崩溃后也一样。下次启动会清理遗留的试跑副本。
- **agent 和检查输出的文字只当文字显示。** agent 输出、检查输出、文件名和 diff 里的转义序列、控制字符和标记，要么原样显示成文字，要么丢弃。只有检查输出里的颜色可以保留。

## 命令行评测

下面的数字测的是冻结版 `rw v13` 命令行的 `--terminal-mode`，这是只用于可信容器的评测模式。桌面应用、`rw tui` 和使用 ACP agent 的 `rw run` 走试跑引擎，没有做过基准测试。

我们用 `gpt-6.3-astra`（medium）对冻结版 `rw v13` 命令行的 `--terminal-mode` 和原版 Codex 做了 76 道配对测试，每题每方各跑一次。两者分别解出 62 道和 60 道。`rw` 的总 token 用量少 59.4%，按报告所列 API 费率估算的费用低 33.4%，P90 耗时短 27.0%。其中 30 个 Python 盲测仓库与开发集没有重叠，双方各解出 22 道。这个子集的 token 用量少 62.2%，估算费用低 34.4%。

由于全量任务的中位耗时比值 95% 置信区间上限超过 0.90 门槛，评分器给出 `TIE_INCONCLUSIVE`。这次自测只覆盖这一种命令行模式。[查看数据、置信区间和敏感性分析](./BENCHMARKS.md)。

## 参与开发

项目使用 Tauri v2、Rust、TypeScript、Effect UI，Monaco 差异视图和 xterm.js 终端都按需加载。`rw tui` 用 ratatui 实现。

[贡献指南](./CONTRIBUTING.zh-CN.md) · [安全政策](../SECURITY.md) · [Apache-2.0](../LICENSE)
