[Read in English](../README.md)

<div align="center">
  <img src="assets/banner.png" alt="Repo Wizard" width="100%">
</div>

<div align="center">
  <br>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest">
    <img src="https://img.shields.io/github/v/release/Fanzzzd/repo-wizard?display_name=tag&sort=semver&style=flat-square" alt="Latest release">
  </a>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest">
    <img src="https://img.shields.io/github/downloads/Fanzzzd/repo-wizard/total.svg?style=flat-square" alt="Total downloads">
  </a>
  <a href="../LICENSE">
    <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="Apache-2.0 License">
  </a>
  <br><br>
  <a href="../README.md">English</a> ·
  <a href="./BENCHMARKS.md">评测报告 (N=76)</a> ·
  <a href="./CONTRIBUTING.zh-CN.md">贡献指南</a> ·
  <a href="./OSS_LAUNCH_KIT.md">发布素材</a>
</div>

<br>

Repo Wizard 是一套共用同一 Rust 内核的 **Tauri v2 + Effect UI 桌面审查工作台** 与 **独立无界面 Rust 编码命令行 (`rw`)**。

日常用 AI 改代码常碰到两种卡点：在聊天窗口手动来回复制代码块容易贴错漏贴，放手让全自动 Agent 自己跑又常常在首轮翻半天目录、反复发送冗长搜索路径，甚至顺手把工作区改乱。Repo Wizard 把两类高频工作流拆开并做实：

1. **Observatory 桌面工作台 (Tauri v2 + 纯 Effect UI)**：通过原生 JSON-RPC 2.0 ACP 客户端连接本机代理并默认启用只读暂存 (`writeTextFile: false`)，借助 BM25 + PageRank 与结构骨架打包上下文，在 Patch Arena 并行对比多个模型的补丁，最后在 Monaco 并排 Diff 视图中按风险顺序逐项审查并原子应用或回滚。
2. **独立 `rw` Rust 命令行 (`--no-default-features --bin rw`)**：面向终端闭环编码任务，收口为 `inspect / edit / verify` 三个固定工具，结合 43 ms 中位耗时的首轮源码优先打包、无损同文件搜索分组、9 框架失败诊断保留与高连续性 KV 前缀缓存。

## 下载与免安装预览

macOS、Windows、Linux 桌面安装包与独立 `rw` CLI 压缩包统一发布在 [GitHub Releases](https://github.com/Fanzzzd/repo-wizard/releases/latest)。

<div align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest"><img alt="Download for macOS" src="https://img.shields.io/badge/Download-macOS-18181b?logo=apple&style=for-the-badge"></a>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest"><img alt="Download for Windows" src="https://img.shields.io/badge/Download-Windows-18181b?logo=windows11&style=for-the-badge"></a>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest"><img alt="Download for Linux" src="https://img.shields.io/badge/Download-Linux-18181b?logo=linux&style=for-the-badge"></a>
</div>

无需安装桌面端，可在普通浏览器中直接体验内置交互式 Demo：

```bash
pnpm install && pnpm web:dev
# 浏览器打开 http://localhost:1420/?demo=1
```

## 实测评测 (`rw v13` 对照原版代理)

在同一台机器、网络隔离容器和同一模型 (`gpt-6.3-astra medium`) 下，我们将单个冻结的 `rw v13` 静态二进制 (`9c7265f8`) 与未修改的原版代理 (`codex` + `codex-code-mode-host`) 做了 76 题配对对照。题集覆盖 24 题基础编程基准与 52 个互不重叠的 2026 真实开源仓库 PR，其中 30 个 Python 仓库完全留作零重叠盲测，所有补丁均通过双次独立复验 (`304/304` 一致)。

<div align="center">
  <img src="assets/benchmark-v13.svg" alt="Repo Wizard v13 评测对比图" width="100%">
</div>

| 评测切片 (`gpt-6.3-astra medium`) | 题数 N | `rw v13` 解出 | `stock` 解出 | 总 Token 变化 | 官方费率 USD (`$8/$0.40/$40`) | `p90` 墙钟耗时 |
|---|---:|---:|---:|---|---|---|
| **Grand Portfolio 全量** | **76** | **62/76 (81.6%)** | 60/76 (78.9%) | **-59.4%** (`[0.340, 0.486]`) | **-33.4%** (`$14.48` vs `$21.73`) | **-27.0%** (`114.3s` vs `156.6s`) |
| **全部 2026 真实仓库 (Tier 2)** | **52** | **38/52 (73.1%)** | 36/52 (69.2%) | **-60.5%** (`[0.326, 0.478]`) | **-34.2%** (`$12.00` vs `$18.23`) | **-31.8%** (`120.7s` vs `177.0s`) |
| **零重叠盲测集 (Batch B + C)** | **30** | **22/30 (73.3%)** | 22/30 (73.3%) | **-62.2%** (`[0.278, 0.516]`) | **-34.4%** (`$6.68` vs `$10.17`) | **-29.1%** (`118.6s` vs `167.3s`) |

**30 个盲测仓库上的机制遥测**：
- 首轮源码优先打包中位耗时 `43 ms` (最大 `118 ms`)，`19/30` 在 Turn 0 直接命中真实目标生产文件 (`16/30` 排在首位)。
- 同文件无损搜索分组在 `157/166` 次搜索 (100% 非空命中) 中生效，离线统计净省 `56,562` tokens (`-43.6%`)，零路径误判。
- 全部 `243/243` 次续轮保持 KV 前缀缓存连续 (先前输入复用中位数 `99.97%`，零断层)。

**数据与统计边界**：全量 `N=76` 通过 Tango 95% 3pp 非劣效下界 (`-2.31pp >= -3.0pp`)，但未修改的自动评分脚本判定为 `TIE_INCONCLUSIVE`，因为全题中位延迟比值 (`0.837`) 的 95% 置信区间上界为 `1.048`，高于规则上限 `0.90` (共同解出题中位延迟为 `-15.0%`，CI `[0.718, 0.946]`)。单独 `N=30` 盲测样本量不足以确立 3pp 非劣效 (`[-11.35pp, +11.35pp]`)，且两道净胜题均位于 22 个开发集仓库中 (其中一题对照组触及了 150 万 token 共享上限)。完整数据、敏感性检验与复现命令见 [docs/BENCHMARKS.md](./BENCHMARKS.md)。

## Observatory 桌面工作台

### 1. 工作区、自动上下文打包与 `Run & Verify` 闭环
打开本地仓库后，可手动勾选文件或启用 **Auto-Cast Context** (BM25 + PageRank + AST 骨架压缩)，直连本机已发现的 ACP 代理 (`opencode acp`、`claude-agent-acp`、`codex-acp`、`gemini --experimental-acp`、`goose acp` 或自定义 stdio 命令)，在右侧面板实时查看阶段进度、验证命令与 token 统计。

<div align="center">
  <img src="assets/step1.png" alt="Repo Wizard 工作区与 Harness v13 面板" width="100%">
</div>

### 2. 仓库星图与 Git 共变更耦合
基于导入引用引力与 Git 历史共变更概率 (`P(B|A)`) 绘制代码依赖图，支持键盘焦点导航、无遮挡标签排布、热点高亮，以及一键召回历史高频联动文件。

<div align="center">
  <img src="assets/step2.png" alt="Repo Constellation 仓库星图" width="100%">
</div>

### 3. 多模型 Patch Arena (并行盲审与 A-vs-B 对比)
把同一条指令同时发给多个本地 ACP 模型，强制只读暂存，通过语言规范化哈希聚合完全一致的修改 (`Consensus N/N`)，对存在分歧的文件直接打开 Monaco A-vs-B 差异视图，按文件挑出最优方案送入统一审查。

<div align="center">
  <img src="assets/step3-arena.png" alt="多模型 Patch Arena 对比" width="100%">
</div>

### 4. 风险优先原子 Diff 审查与本地交叉熵辅助
补丁引擎按精确匹配 -> 缩进归一化 -> 严格阈值的模糊匹配四级解析，默认按风险从高到低排序，展示捕获的测试验证摘要、快捷键 (`j/k/a/r/d`) 与留一法 3-gram 交叉熵指标，并在写盘前自动创建逐文件备份，随时原子回滚。

<div align="center">
  <img src="assets/step4.png" alt="风险优先 Monaco Diff 审查" width="100%">
</div>

### 5. Git 历史考古与 5 套暗/亮双色无障碍主题
扫描提交记录提炼高频改动热点、核心依赖枢纽与长期沉睡模块，支持一键导出 1200x630 矢量海报，并提供 5 套通过 WCAG 对比度核验的暗色与亮色主题 (`Cornflower`、`Ember`、`Sage`、`Violet`、`Effect`)。

<div align="center">
  <img src="assets/step5-tarot-light.png" alt="Repo Tarot 亮色 Ember 主题" width="100%">
</div>

## 独立 `rw` 命令行

不依赖任何桌面 WebView 库即可编译独立的 Rust 可执行文件：

```bash
cargo build --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw
```

常用命令：

```bash
# 只读查看版本、Git 状态与本机可用 ACP 代理 (不触发模型调用，不泄露环境变量)
rw --version
rw doctor --json

# 按任务描述将最相关的生产代码与骨架打包为有界 JSON
rw pack "Fix snapshot rollback error propagation in harness.rs" --repo . --budget 4800

# 在本地仓库运行带自动验证的闭环修复
rw run "Fix snapshot rollback error propagation" --repo . --verify "cargo test" --max-turns 2

# 运行离线 Rust 补丁匹配与上下文打包微基准
rw bench micro
```

提示词若以 `-` 开头，可用 `--` 分隔 (`rw run -- -literal prompt`)；所有子命令的 `-h` / `--help` 均无副作用。

## 技术栈

- **核心与 CLI**：Rust、Tauri v2、Tokio、`oxc_parser`、原生 JSON-RPC 2.0 ACP 客户端、4 级补丁引擎
- **前端界面**：纯 Effect UI (`effect@4.2.1`，无 React / Zustand)、TypeScript、Tailwind CSS v4、Vite 6
- **代码对比**：裁剪后的 Monaco `editor.api` + Monarch 语法高亮 (移除无用语言 IntelliSense Worker，产物体积缩减 78%)
- **自动化验证**：Vitest + `@effect/vitest` (85 项 UI 单测)、Cargo Test + Clippy (247 项库单测 + 7 项 `rw` CLI 单测)、4 套 Python 评测单测 (130 项)

## 安全提示

Repo Wizard 在应用修改前会自动为受影响文件创建独立备份，并对 ACP 代理默认启用只读暂存 (`writeTextFile: false`)，确保所有改动在人工确认后才落盘。在大型仓库执行自动验证或批量重构前，仍建议保持工作区处于 Git 版本控制之下。

## 开源协议

基于 [Apache-2.0 License](../LICENSE) 开源。安全漏洞反馈流程见 [SECURITY.md](../SECURITY.md)，本地开发与提交规范见 [贡献指南](./CONTRIBUTING.zh-CN.md)。
