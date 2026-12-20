<p align="center">
  <img src="assets/banner.png" alt="Repo Wizard 桌面工作区。选文件、写提示，逐个文件审查 AI 的改动。">
</p>

<p align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases">下载桌面版</a> ·
  <a href="#试用工作区">试用示例</a> ·
  <a href="#rw-命令行">rw 命令行</a> ·
  <a href="../README.md">English</a>
</p>

# Repo Wizard

在 Repo Wizard 里，你可以边看代码边写提示，把提示复制到常用的 AI 对话里，再把整段回复贴回来，逐个文件看改动。也可以直接连接本机的编程助手。喜欢 A 的实现、B 的测试？两份都能留下。

## 试用工作区

[下载 macOS、Windows 或 Linux 桌面版](https://github.com/Fanzzzd/repo-wizard/releases)。截图来自当前源码。如果发布版还没有你想用的功能，可以[从源码构建](CONTRIBUTING.zh-CN.md#本地开发)。

只想先试试手感，可以用 Node 22+ 和 pnpm 10+ 在仓库根目录运行以下命令。

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

开发服务器运行时，点这里[打开本地示例](http://localhost:1420/?demo=1)。里面有一个发送 webhook 的小项目和两份预先写好的补丁，无需账号或模型。示例文件只保存在内存中，复制操作会使用系统剪贴板。

![左侧是文件树和已选文件的 token 估算，中间是 Monaco 代码预览，右侧可以写提示、复制和粘贴回复。](assets/workspace.png)

### 用你熟悉的 AI 对话

1. **选文件。** 在桌面端打开仓库，点文件名看源码，勾选后才会把内容放进提示。点 **Full** 可以改用代码大纲。按 token 数排序，就能看出哪个文件占用最多。**Related files** 可以查依赖，**Signals** 会结合导入关系和可用的 Git 历史推荐任务。
2. **写提示。** 改代码用 **Edit**，读代码、问问题用 **Q&A**。点 **Manage** 可以加入文件树、Git 差异、已捕获的终端输出或自定义规则。输入框下方估算的是文件和任务描述的 token 数。点 **Preview** 可以看完整提示和总量估算。
3. **复制并粘贴。** 点 **Generate & Copy Prompt**，把提示发给 AI。把完整的 Markdown 回复粘到 **Paste response**，点 **Review**。在浏览器里可以直接点 **Try example**。示例只支持整文件替换已有文件，桌面端还支持统一差异和查找替换块。

拖动分隔线可以调整面板大小，双击恢复默认布局。用 `⌘P` 找文件，`⌘K` 打开命令面板。Windows 和 Linux 上把 ⌘ 换成 Ctrl。

## 比较两份补丁

打开示例的 **Patch Arena**。两份方案都能在 webhook 收到 504 后重试。区别在第 6 行。A 用事件 ID，B 每次调用函数时生成一个新 UUID。同一次调用里的重试都能复用原来的键，但队列再次投递同一事件时，只有 A 能沿用上次的键。

![在 Patch Arena 中，发送逻辑选 A，测试选 B，重试策略采用两边相同的版本。](assets/compare.png)

在 `deliver.js` 上选 **Use A**，在 `deliver.test.js` 上选 **Use B**，再给 `retry.js` 选 **Use shared version**。B 的测试会检查两次 HTTP 请求的键是否相同。要覆盖队列重新投递，还得把同一事件交给 `deliver()` 两次。

### 直接连接本机助手

在桌面端右侧选 **Agent** 或 **Compare**，点 **Set up agents**。用 **Probe** 探测可信的 Agent Client Protocol（ACP）命令，例如 `opencode acp`。选择或探测服务商时可能会启动本地程序，程序仍拥有操作系统赋予的权限。服务商可能收到代码，并对每次调用收费。

- **Agent** 生成一份补丁或回答问题。打开 **Auto-verify** 且已有检查命令时，**Run & Verify** 会自动选取上下文，临时写入改动并执行命令。将轮数设为 2 可以在检查失败后尝试修复一次。检查命令可能在仓库外留下影响。
- **Compare** 把同一份提示发给两到四组不同的服务商和模型组合，不请求 ACP 写文件或使用终端的权限。也可以在 **Paste responses** 中粘贴多份回复，依次在本地解析，然后到 Patch Arena 逐个文件选版本。

## 对照本地快照审查

在示例中点 **Review 3 files**。红绿差异显示所选版本相对原文件的改动，字母标记说明版本来自哪份补丁。**No checks run** 表示这组改动还没跑过检查。

![审查页对照快照显示随机键和事件 ID 的差异。三个文件均待处理，尚未执行检查。](assets/review.png)

桌面端点 **Apply file** 就会写入该文件，点 **Revert file** 可恢复快照。批量操作遇错会停止，之前写入的改动会保留。**Finish review** 会删除备份，未应用的文件保持原样。请先提交或备份代码，混选后再跑一次项目测试。示例只模拟这些操作。

焦点在审查控件上时，`j` / `k` 切换文件，`a` 应用，`r` 回退，`d` 切换并排和行内视图。可在 Settings 关闭字母快捷键。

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
