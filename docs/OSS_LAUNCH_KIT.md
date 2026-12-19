# Repo Wizard OSS Launch & Distribution Kit

Ready-to-use public metadata, release notes, and launch copy grounded strictly in verified Repo Wizard `v13` measurements and repository architecture.

## 1. GitHub Repository Metadata

- **About Description (160 chars max)**:
  `Rust + Effect UI desktop workbench and standalone rw CLI harness for source-first context packing, multi-model ACP diff review, and verified atomic patches.`
- **Recommended GitHub Topics**:
  `rust`, `tauri`, `effect-ts`, `coding-agent`, `code-review`, `diff`, `acp`, `developer-tools`, `monaco-editor`, `context-packing`, `llm-tools`, `cli`
- **Social Preview Image**: Upload `docs/assets/social-preview.png` (`1280x640`) in GitHub `Settings -> General -> Social preview`.

---

## 2. GitHub Release Notes Template

```markdown
## Highlights

### Standalone `rw` v13 Rust Coding Harness
- **Turn-0 source-prioritized context packer (`43 ms` median on blind repos)**: Traverses up to depth 6 with Tier-0 path pre-probing, dotted-module and symbol ranking, and `<= 1,200`-token large-repo body caps.
- **Lossless same-file search grouping**: Collapses repeated search paths into `FILE <path>` blocks (`-43.6%` search tokens across 30 blind repositories, with automatic control-character fallback).
- **9-runner diagnostic fidelity & semantic verification gate**: Preserves primary compiler/test failure blocks across pytest, unittest, Vitest, Jest, go test, cargo test, gcc/clang, rustc, and tsc; keeps pure VCS inspection commands (`git status`, `ls`) from falsely marking edits verified; fixes POSIX process-group timeout cleanup (`kill(-pgid, SIGKILL)`).
- **New CLI commands & safety**: Side-effect-free `-h`/`--help` at every subcommand, `--version`, and read-only `rw doctor [--json]` environment diagnostics.

### Observatory Desktop Workbench (Tauri v2 + Pure Effect UI)
- **Zero-React Effect UI rebuild**: Single-state architecture with 5 restored WCAG-compliant dark/light themes (`Cornflower`, `Ember`, `Sage`, `Violet`, `Effect`), instant `⌘K` / `Ctrl+K` Command Palette, and interactive browser preview (`?demo=1`).
- **Native Rust ACP Client & Multi-Model Patch Arena**: Auto-discovers local ACP agents (`opencode`, `claude-agent-acp`, `codex-acp`, `gemini`, `goose`), runs concurrent side-by-side proposals in read-only staging mode, clusters semantically identical patches via canonical hashing, and opens Monaco A-vs-B disagreement diffs.
- **Closed-Loop `Run & Verify` UI & Risk-First Diff Review**: Inline Auto-Cast context disclosure, live stage progress + token telemetry, auto-expanded failed verification output, keyboard navigation (`j/k/a/r/d`), and leave-one-out 3-gram entropy scoring.
- **Backend & Packaging Hardening**: Bounded async Git commands, fixed ignore-rule file watcher filtering, generation-scoped PTY cleanup, safe Windows launcher install (removed `setx` PATH truncation), and split frontend bundles eliminating `>500 kB` chunk warnings.

### Audited Benchmark Snapshot (`gpt-6.3-astra medium`, `rw v13` vs stock)
- **Grand Portfolio (`N = 76`, 52 distinct 2026 repos + 24 coding tasks)**: `62/76` vs `60/76` (`n10=2, n01=0`, Tango 95% noninferiority `-2.31pp >= -3.0pp` PASS), `-59.4%` tokens, `-33.4%` official-rate USD (`$14.48` vs `$21.73`), `-15.0%` common-solved p50 latency, `-27.0%` p90 wall time (`114.3s` vs `156.6s`).
- **Zero-Overlap Sealed Blind Holdout (`N = 30` 2026 Python repos)**: `22/30` vs `22/30`, `-62.2%` tokens, `-34.4%` official-rate USD, `-29.1%` p90 wall time.
- **Caveats**: Automated scorer verdict remains `TIE_INCONCLUSIVE` because all-task p50 latency CI upper bound (`1.048`) sits above its `0.90` ceiling; blind `N=30` alone is underpowered for a 3pp noninferiority bound; both RW-only wins occurred in dev. Full data in `docs/BENCHMARKS.md`.
```

---

## 3. Show HN / Reddit (`r/LocalLLaMA`, `r/rust`, `r/programming`)

**Title**: `Show HN: Repo Wizard – Rust coding harness (-59% tokens on 76 paired tasks) and Effect UI diff workbench`

**Body**:

I built Repo Wizard because I got tired of two opposite failure modes in AI coding tools: copying code blocks out of chat windows by hand, or letting an autonomous agent burn a million tokens reading the same files and silently mutating my working tree.

Repo Wizard splits the problem into two pieces built on the same Rust core:

1. **A Tauri v2 + Effect UI desktop workbench** for human-in-the-loop review. It connects to local ACP agents (`opencode`, `codex-acp`, `claude-agent-acp`, `gemini`, `goose`) with read-only staging (`writeTextFile: false`) so agents return patches instead of writing straight to disk. You can run two models side by side in Patch Arena, compare their disagreements in Monaco diff, check a local 3-gram entropy score for statistically unusual added lines, and apply or revert atomically with per-file backups.
2. **A standalone headless Rust CLI (`rw`)** for terminal coding loops. Instead of letting the model wander from turn 0 with 15 overlapping tools, `rw` freezes a 3-tool surface (`inspect`, `edit`, `verify`), packs the top relevant production files in ~43 ms on turn 0 (capped at 1,200 tokens), groups repeated same-file search hits to cut search output by 43.6%, preserves primary compiler/test failure blocks across 9 test runners, and keeps KV prefix cache continuity intact across follow-up turns (`99.97%` median prior-input reuse on blind runs).

We ran a paired containerized benchmark on `gpt-6.3-astra` (`medium`) comparing a single frozen `rw v13` binary against an unmodified stock agent across 76 tasks (24 Tier 1 coding benchmarks + 52 distinct 2026 open-source repositories, 30 of which were zero-overlap blind holdouts graded with dual isolated replays):

- **Grand Portfolio (`N = 76`)**: `62/76` vs `60/76` (`n10=2, n01=0`), `-59.4%` tokens (`95% CI [0.340, 0.486]`), `-33.4%` official-rate USD (`$14.48` vs `$21.73`), `-27.0%` p90 wall latency (`114.3s` vs `156.6s`).
- **Sealed Blind Holdout (`N = 30`)**: `22/30` vs `22/30`, `-62.2%` tokens, `-34.4%` official-rate USD, `-29.1%` p90 wall latency.

To be transparent about the limits: our strict automated scorer still labels the run `TIE_INCONCLUSIVE` because the all-task median latency CI upper bound (`1.048`) crosses its `0.90` ceiling (even though common-solved median latency is `-15.0%`, CI `[0.718, 0.946]`). Also, both `rw`-only wins were in the 22-repo dev split (including one where the stock agent hit the shared 1.5M-token cap), and `N=30` blind repos alone cannot prove a 3pp noninferiority margin.

Repo (Apache-2.0): https://github.com/Fanzzzd/repo-wizard
Full benchmark audit & caveats: https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

Happy to answer questions on the Rust context packer, KV cache prefix stability, or migrating a Tauri app off React onto pure Effect UI.

---

## 4. X / Twitter Launch Post (Short Thread)

**Post 1 (Main Hook)**:
Most coding agents spend half their budget wandering a repo on turn 0 and re-sending the same file paths on every grep.

We tested a 3-tool Rust harness (`rw`) against a stock agent on 76 paired tasks (52 real 2026 repos, 30 blind) using the exact same model (`gpt-6.3-astra`):
- 59.4% fewer tokens (62.2% fewer on the 30 blind repos)
- 33.4% lower official-rate USD
- 27.0% lower p90 wall time
- 62/76 solved vs 60/76 (22/30 vs 22/30 on blind)

Open source (Apache-2.0): https://github.com/Fanzzzd/repo-wizard

**Reply 1 (How it works)**:
Why it saves tokens without tanking prompt cache hit rate:
1. 43 ms Turn-0 Rust packer hits a gold production file on 19/30 blind repos upfront (capped at 1,200 tokens).
2. Lossless same-file search grouping cuts search tokens by 43.6% (56,562 tokens saved across 30 blind repos).
3. Frozen 3-tool schema (`inspect`, `edit`, `verify`) keeps 99.97% median KV prefix reuse across 243 blind follow-up turns.

**Reply 2 (Desktop App + Honest Caveats)**:
It also ships as a Tauri v2 + pure Effect UI desktop app: read-only ACP agent staging, side-by-side multi-model Patch Arena diffs, Git co-change constellation map, and atomic rollback.

Full numbers and statistical caveats (including why our strict scorer labels N=76 `TIE_INCONCLUSIVE` on all-task p50 CI and why N=30 blind needs N>=125 for a 3pp NI margin): https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

---

## 5. 中文社区发布稿 (V2EX / 掘金 / 公众号 / 即刻)

### 标题候选
- `开源 Repo Wizard：一套省下 59% Token 的 Rust 编码 Harness，以及零 React 的多模型 Diff 审查工作台`
- `我们在 52 个 2026 真实开源仓库上配对实测了自研 Rust 编码 Harness：Token 少 59.4%，账单省 33.4%，现已完整开源`

### 正文 (适合 V2EX / 掘金 / 公众号)

写 Repo Wizard 的时候，我一直被两件具体的事卡着。要么在网页聊天框里手动复制粘贴代码块，改三个文件就能贴错两处；要么放手让全自动 Agent 自己跑，结果它开局先翻十几轮目录、反复 grep 同一批文件路径、把上下文塞到上百万 token，顺手把工作区改乱。

后来我把这件事拆成共用同一套 Rust 内核的两件工具，都放在 Repo Wizard 里开源了 (Apache-2.0)。

第一件是面向日常人工把关的桌面工作台，底层 Tauri v2，前端已经从 React + Zustand 整套迁到了纯 Effect UI。它通过原生 JSON-RPC 2.0 ACP 客户端直连本机的 `opencode`、`codex-acp`、`claude-agent-acp`、`gemini`、`goose` 等代理，但在协议层强制开启只读暂存 (`writeTextFile: false`)，不让模型悄悄改盘，而是把补丁拉进 Monaco 并排 Diff 视图里逐项审查、原子应用或一键回滚。工作台还带了多模型 Patch Arena (同时跑两个模型、按语言规范化哈希聚合一致补丁、只把分歧拉出来做 A-vs-B 对比)、Git 历史共变更星图，以及按 3-gram 交叉熵标记异常新增代码的辅助指标。

第二件是能脱离桌面独立编译的 Rust 命令行编码 Harness (`rw`)。这套内核最近花了不少精力做配对评测。我们发现，很多 Agent 浪费钱和拖慢尾延迟，根源出在三个工程细节上：开局没有针对源码做有界打包、搜索结果每行重复打印长路径、验证失败时的日志被暴力截断或者非测试命令 (`git status`) 误把状态标成已通过。`rw v13` 把工具面收口到 `inspect / edit / verify` 三个固定工具，首轮在本地用 43 毫秒中位耗时把最相关的生产源码压缩到 1,200 tokens 以内送进上下文，把同文件搜索结果无损折叠，并在 9 种常见测试与编译框架上保留第一段关键报错块，同时严格维持前缀只追加以保住 KV Cache 命中率。

为了确认这些改动经得起检验，我们在同一台机器、同一套网络隔离容器和同一个模型 (`gpt-6.3-astra medium`) 下，把单个冻结的 `rw v13` 二进制和未修改的 `stock` 代理做了 76 题配对对照。76 题包含 24 题基础编程题和 52 个互不重叠的 2026 真实开源仓库 PR，其中 30 个 Python 仓库完全留作零重叠盲测，所有补丁都在独立容器里做双次复验 (304 份回执全部一致)：

- 全量 76 题：`rw v13` 解出 62/76，对照组 60/76 (无单题回退，Tango 95% 非劣效下界 `-2.31pp >= -3pp` 通过)；总 Token 少 59.4%，按官方费率 (`$8 / $0.40 / $40`) 折算成本少 33.4% (`$14.48` 对 `$21.73`)，共同解出题中位耗时降 15.0%，`p90` 尾延迟降 27.0% (`114.3s` 对 `156.6s`)。
- 30 个零重叠盲测仓库：双方同为 22/30；`rw v13` 总 Token 少 62.2%，官方折算成本少 34.4%，`p90` 延迟降 29.1%。在盲测轨迹里，首轮打包有 19/30 命中真实目标生产文件，同文件搜索分组在 157/166 次调用中直接省掉 56,562 个离线统计 tokens，243 次续轮的 KV 前缀延续中位数保持在 99.97%。

数据边界我也提前说清楚。我们内置的严格自动判定脚本给全量 76 题打的标签依然是 `TIE_INCONCLUSIVE`，原因是全题中位延迟比值虽然点估计在 `0.837`，但 95% 置信区间上界是 `1.048`，超出了脚本设定的 `0.90` 门槛；另外 30 个盲测样本量本身不足以单独证明 `3pp` 非劣效，两道净胜题都出在 22 个开发集仓库里 (其中一题是对照组触及了 150 万 token 共享上限)。我们把全部原始统计口径、敏感性检验和复现命令都写进了 `docs/BENCHMARKS.md`，没有挑好看的数字发。

如果不想装桌面端，执行 `pnpm web:dev` 后在浏览器打开 `/?demo=1` 就能直接体验全部 5 个视图；只想用命令行，用 `cargo build --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw` 就能编出不依赖任何 GUI 库的独立 `rw` 二进制，运行 `rw doctor` 可以直接检查本机环境与可用 ACP 代理。

项目地址：https://github.com/Fanzzzd/repo-wizard
完整评测与边界说明：https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

### 短帖 (即刻 / 朋友圈 / 开源周刊投稿)

把 Repo Wizard 重新整理发布了一版。底子是一套 Rust 写的编码上下文与补丁审查内核，外层拆成 Tauri v2 + Effect UI 桌面工作台和独立命令行 `rw`。桌面端支持本地 ACP 代理只读暂存、双模型 Patch Arena 对比和 Monaco 原子回滚；命令行在 `gpt-6.3-astra` 的 76 题配对对照 (含 30 个 2026 零重叠盲测仓库) 里，保持 62/76 对 60/76 (盲测 22/30 对 22/30) 的同时，把总 Token 压低了 59.4%，官方折算费用少 33.4%，`p90` 尾延迟快 27.0%。源码、评测脚本和数据边界说明都在仓库里：https://github.com/Fanzzzd/repo-wizard
