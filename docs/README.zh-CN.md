# Repo Wizard

把同一个任务交给两个编程助手，并排看它们改得哪里不一样，逐个文件选好版本，审完再应用。

[下载桌面端](https://github.com/Fanzzzd/repo-wizard/releases/latest) · [本地运行示例](#本地运行示例) · [`rw` 命令行](#rw-命令行) · [评测报告](./BENCHMARKS.md) · [English](../README.md)

<div align="center">
  <img src="assets/banner.png" alt="Repo Wizard Patch Arena 示例对比：左方案同时保留回滚报错与原始测试报错，右方案只保留回滚报错。" width="100%">
</div>

*示例工作区*：两种写法都会报告回滚失败，只有左边保留了原始测试报错 (`{diag}`)。

## 为什么用 Repo Wizard

1. **在 Patch Arena 直接看有实质影响的差异。** 把同一条提示同时发给本机已有的 ACP 编程助手（`claude-agent-acp`、`codex-acp`、`gemini --experimental-acp`、`goose acp`、`opencode acp`）。规范化后一致的文件自动合并为 `Consensus 2/2`，有分歧的文件直接打开方案对方案并排 Diff（**Compare A vs B**），不用自己拿两份补丁反复对照原文件。
2. **按文件挑版本，审完再写入磁盘。** 可以文件 A 选左边、文件 B 选右边。Patch Arena 在协议层请求只读能力（`writeTextFile: false`，不暴露终端工具），让助手先提交候选方案，再进入按风险从高到低排列的 Monaco Diff 审查队列，按文件应用或通过临时快照回滚。
3. **顺手带出历史上总是一起改的文件。** Repo Constellation 把静态导入关系和 Git 历史共变更记录画在同一张图里（示例中 `harness.rs` 与 `turns.ts` 共同修改过 14 次），方便在派活前把容易漏掉的联动文件拉进上下文。

## 本地运行示例

无需配置模型或 API 密钥，拉取仓库后即可在浏览器里完整体验 Patch Arena、A-vs-B 对比、内存内模拟审查、星图与考古视图：

```bash
pnpm install && pnpm web:dev
```

打开 `http://localhost:1420/?demo=1&view=arena&compare=src-tauri/src/harness.rs` 可直接跳到回滚报错分歧处，选定方案后点击 **Review picks (2)** 体验完整流转。

要在真实项目里跑多个本地代理，请从 [GitHub Releases](https://github.com/Fanzzzd/repo-wizard/releases/latest) 下载 macOS、Windows 或 Linux 桌面安装包并配置至少一个本机 ACP 代理（模型调用费用由所选提供方计费）。

## 功能界面预览

### 1. Patch Arena：并排对比，按文件选版本
同时向多个模型发起同题提案（界面内发起按钮文字为 **Launch Wizard Duel**）。一致改动折叠为 `Consensus 2/2`，分歧文件标出 `Disagreement` 并一键进入 **Compare A vs B**。

<div align="center">
  <img src="assets/step1-arena.png" alt="Patch Arena 展示 turns.ts 的 Consensus 2/2 与 harness.rs 的 Disagreement" width="100%">
</div>

### 2. 风险优先 Diff 审查
候选改动经由四级补丁匹配器（精确匹配、缩进归一化、规范化匹配、严格阈值模糊匹配）解析后按风险分降序排列，打开即自动滚动到首个变更块，支持键盘操作（`j`/`k` 切换、`a` 应用、`r` 回滚、`d` 切换分屏/行内）。点击 **Finish Review** 会保留已应用改动并释放临时备份。

<div align="center">
  <img src="assets/step2-review.png" alt="风险优先 Monaco Diff 审查展示 harness.rs 回滚报错差异与验证状态" width="100%">
</div>

### 3. Repo Constellation（Ghosts 视图）
切换到 **Ghosts** 透镜，可高亮静态导入看不出来的 Git 历史共变更文件，点击 **Summon Accomplices** 一键加入当前上下文。

<div align="center">
  <img src="assets/step3-constellation.png" alt="Repo Constellation Ghosts 视图高亮 harness.rs 与 turns.ts 的共变更连线" width="100%">
</div>

### 4. 工作区、自动上下文打包与 `Run & Verify`
可手动勾选上下文文件，或在编排面板使用 **Auto-Cast Context** 自动选取相关源码与骨架。开启 `Auto-Verify` 后，`Run & Verify` 会按验证命令执行闭环修改与校验（运行测试时会临时落盘，失败自动恢复）。

<div align="center">
  <img src="assets/step4-workspace.png" alt="Repo Wizard 工作区展示 harness.rs 源码与右侧编排面板" width="100%">
</div>

### 5. Git 历史考古与 5 套暗/亮双色无障碍主题
Repo Tarot 基于 Git 历史启发式规则汇总高频改动热点、核心依赖枢纽与长期沉睡模块，支持一键导出矢量海报，并提供 5 套通过 WCAG 对比度核验的暗色与亮色主题（`Cornflower`、`Ember`、`Sage`、`Violet`、`Effect`）。

<div align="center">
  <img src="assets/step5-tarot-light.png" alt="Repo Tarot 亮色 Ember 主题卡片视图" width="100%">
</div>

## `rw` 命令行

同一套 Rust 上下文打包、补丁引擎与验证闭环也以独立无界面二进制 `rw` 发布，不依赖任何桌面 WebView 库。

### 安装

优先从 [GitHub Releases](https://github.com/Fanzzzd/repo-wizard/releases/latest) 下载对应平台（macOS / Linux / Windows）的 `rw-<tag>-<target>` 预编译压缩包与 `SHA256SUMS.txt`；也可从源码构建：

```bash
cargo build --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw
```

### 快速上手

离线检查（无需 API 密钥，不触发模型调用）：

```bash
rw --version
rw doctor --json
rw pack "How does Patch Arena choose a winner per file?" --repo . --budget 4800
```

实跑命令：

```bash
# 默认 ACP 模式（调用本机 OpenCode ACP）
rw run "Fix snapshot rollback error propagation" --repo . --verify "cargo test" --max-turns 2

# 评测使用的三工具闭环模式（inspect / edit / verify，默认保留磁盘改动）
rw run "Fix snapshot rollback error propagation" --repo . \
  --terminal-mode --responses-url http://127.0.0.1:8317/v1 --model gpt-6.3-astra
```

提示词若以 `-` 开头，可用 `--` 分隔（`rw run -- -literal prompt`）；所有子命令的 `-h` / `--help` 均无副作用。

### 命令行实测摘要

在我们自行组织的 `gpt-6.3-astra` (`medium`) 76 组配对测试里，冻结版 `rw v13` 命令行（`--terminal-mode`）解出率与原版 Codex 持平（`62/76` 对 `60/76`；30 道零重叠 Python 盲测题解出完全相同的 `22/30`），总 token 减少 **59.4%**，按报告费率折算的预估费用降低 **33.4%**（`$14.48` 对 `$21.73`），全部 `152/152` 组双次评分回执一致。

本次测试仅评估命令行版（单模型、每题单次 rollout）。由于全题中位耗时比值（`0.837`，95% 置信区间 `[0.745, 1.048]`）上界超过自动评分脚本设定的 `0.90` 门槛，综合判定为 **`TIE_INCONCLUSIVE`**；此外剔除开发集中对照组触及 150 万 token 上限的一题后，合并非劣效下界会退至 `-3.60pp`（低于 `-3pp`）。完整数据表、机制遥测（首轮 43 ms 中位打包、离线搜索分组减少 43.6% token、99.97% 前缀复用中位数）、敏感性检验与复现方式见 [docs/BENCHMARKS.md](./BENCHMARKS.md)。

## 安全与信任边界说明

- **Patch Arena**：在 ACP 协议层声明只读能力（`writeTextFile: false`，不提供终端工具），促使合规代理只返回候选补丁；协议能力声明并非操作系统级沙箱，请仅运行信任的本地二进制。
- **Diff Review**：应用改动前会对目标文件做临时备份，审查期间可按文件回滚；点击 **Finish Review** 会释放该临时备份。
- **`Run & Verify` / `rw run --terminal-mode`**：会写入候选改动并执行你指定的验证命令。运行自动验证或批量重构前，请确保仓库受 Git 版本控制。

## 技术栈与贡献

- **桌面端与内核**：Rust、Tauri v2、Tokio、`oxc_parser`、原生 JSON-RPC 2.0 ACP 客户端、四级补丁引擎
- **前端界面**：纯 Effect UI（`effect@4.2.1`，无 React / Zustand）、TypeScript、Tailwind CSS v4、Vite 6、裁剪后的 Monaco `editor.api` + Monarch 语法高亮
- **自动化验证**：Vitest + `@effect/vitest`（86 项 UI 单测）、Cargo Test + Clippy（247 项库单测 + 7 项 `rw` CLI 单测）、4 套离线 Python 评测单测（130 项）

基于 [Apache-2.0](../LICENSE) 协议开源。本地开发与贡献流程见 [贡献指南](./CONTRIBUTING.zh-CN.md)，安全漏洞反馈见 [SECURITY.md](../SECURITY.md)。
