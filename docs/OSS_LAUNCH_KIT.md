# Repo Wizard OSS Launch & Distribution Kit

Public metadata, release notes, and channel-specific launch drafts aligned with our 3-model OSS positioning council (Astra, Claude Opus 5.5, Carbon).

## 1. GitHub Repository Metadata

- **About Description (160 chars max)**:
  `Compare AI patches side by side, pick a version per file, and review the combined diff before applying. Open-source desktop app for ACP agents + rw CLI.`
- **Recommended GitHub Topics**:
  `agent-client-protocol`, `claude-code`, `codex`, `multi-agent`, `ai-code-review`, `diff`, `rust`, `tauri`, `monaco-editor`, `developer-tools`, `cli`, `effect-ts`
- **Social Preview Assets**:
  - GitHub / X / Discord (`1280x640`): upload `docs/assets/social-preview.png` (`Settings -> General -> Social preview`).
  - WeChat / 即刻 Square (`1080x1080`): `docs/assets/social-preview-zh-square.png`.

---

## 2. GitHub Release Notes Template

```markdown
## Highlights

### Patch Arena & Risk-First Atomic Review (Desktop App)
- **Side-by-side proposal-vs-proposal diff (`Compare A vs B`)**: Send one task to multiple local ACP coding agents (`claude-agent-acp`, `codex-acp`, `gemini --experimental-acp`, `goose acp`, `opencode acp`), collapse matching files to `Consensus`, inspect differing files directly against each other, pick a winner per file, and stage the combined diff.
- **Read-only ACP staging & temporary-backup review**: Patch Arena requests read-only ACP capabilities (`writeTextFile: false`, no terminal tool), sorts staged edits highest risk first, auto-scrolls to the first changed hunk, and supports per-file `Apply`/`Revert` plus keyboard triage (`j/k/a/r/d`).
- **Observatory UI & Bundle Upgrades**: Restored WCAG AA contrast across all 5 dark/light themes (`Cornflower`, `Ember`, `Sage`, `Violet`, `Effect`), tokenized light-mode Constellation (`Ghosts` co-change arcs) and Tarot views, added an interactive browser demo (`?demo=1`), and reduced production entry JS from `614 kB` to `202 kB` (`dist/` from `~16 MB` to `3.5 MB`).

### Backend, Security & Standalone `rw` CLI Hardening
- **New `rw` CLI commands & safety**: Side-effect-free `-h`/`--help` on every subcommand, `--version`, `--` literal separator, and read-only `rw doctor [--json]` (basenames only, zero environment leakage). Prebuilt `rw-<tag>-<target>` archives with `SHA256SUMS.txt` now ship alongside desktop installers.
- **Desktop reliability fixes**: Removed Windows `setx` PATH truncation in launcher setup, moved ordinary Git commands to bounded async execution, fixed ignore-rule file watcher filtering, fixed extensionless search false matches, and added generation-scoped PTY session cleanup.

### Author-Run `rw v13` CLI Benchmark Note (`gpt-6.3-astra medium`)
- Across 76 paired tasks (24 coding + 22 dev repos + 30 zero-overlap held-out Python repos), the frozen `rw v13` CLI (`--terminal-mode`) matched stock Codex's solve rate (`62/76` vs `60/76`; identical `22/30` held-out) with `-59.4%` total tokens and `-33.4%` lower estimated USD at stated rates (`$14.48` vs `$21.73`). Automated scorer verdict: `TIE_INCONCLUSIVE` (all-task p50 latency CI `[0.745, 1.048]` crosses the `0.90` ceiling). CLI only, single model, single rollout; see `docs/BENCHMARKS.md`.
```

---

## 3. Show HN / Reddit (`r/programming`, `r/rust`, `r/LocalLLaMA`)

**Title**: `Show HN: Repo Wizard – Compare coding agents' patches file by file before applying`

**Body**:

When you ask an AI coding agent to fix a tricky error path, you usually see one patch against HEAD and have to guess what it quietly omitted. In our sample workspace (`src-tauri/src/harness.rs`), two models both fix a swallowed snapshot rollback error: one returns both the rollback failure and the original verify diagnostic, while the shorter fix drops the original test error entirely.

Repo Wizard is an open-source desktop app (Tauri v2 + Rust + Effect UI) that sits on top of the local ACP coding agents you already run (`claude-agent-acp`, `codex-acp`, `gemini --experimental-acp`, `goose acp`, `opencode acp`):

1. Send one prompt to two agents in **Patch Arena**. Files with identical normalized edits collapse to `Consensus`; differing files open directly in a side-by-side **Compare A vs B** Monaco diff.
2. Pick a winner per file, then review the combined diff against your working tree sorted highest risk first, with per-file temporary snapshots for `Apply` and `Revert` (note: mixing files from two models can combine incompatible assumptions, so always run fresh tests after staging).
3. Patch Arena requests read-only ACP capabilities (`writeTextFile: false`, no terminal tool) so compliant agents return proposals instead of editing disk directly. For `Run & Verify` closed-loop runs, Repo Wizard does write candidate edits temporarily to run your test command and restores on failure.

If you want to inspect the sample without configuring any model provider, check out the repo and run `pnpm install && pnpm web:dev`, then open `http://localhost:1420/?demo=1&view=arena&compare=src-tauri/src/harness.rs` (clicking **Review picks (2)** runs in-memory in the browser).

The same Rust context-packing and patch core also ships as a standalone headless CLI (`rw`). On 76 paired tasks using `gpt-6.3-astra` (`medium`, single rollout), `rw v13` (`--terminal-mode`) matched stock Codex's solve rate (`62/76` vs `60/76`; identical `22/30` on 30 held-out Python repos) at 33.4% lower estimated cost at stated rates (`-59.4%` total tokens). Our own scorer still marks the overall run `TIE_INCONCLUSIVE` because the all-task median latency 95% CI upper bound (`1.048`) crosses its `0.90` ceiling; full numbers and caveats are in `docs/BENCHMARKS.md`.

Repo (Apache-2.0): https://github.com/Fanzzzd/repo-wizard

---

## 4. X / Twitter Launch Sequence

### Launch Thread 1 (Desktop Patch Arena — Primary Launch)

**Post 1** (Attach `docs/assets/banner.png`):
Both patches report a failed rollback. Only one keeps the original test error.

Repo Wizard runs two local coding agents on the same task, collapses matching files to Consensus, opens disagreements directly A-vs-B, and lets you pick by file before writing to disk.

Open source (Apache-2.0): https://github.com/Fanzzzd/repo-wizard

**Reply 1**:
Left (`Claude Sonnet` in the sample workspace) formats both `{rb_err}` and `{diag}` when rollback fails after a failed test. Right (`Codex`) uses a shorter `map_err` that drops `{diag}`.

Works with `claude-agent-acp`, `codex-acp`, `gemini`, `goose`, and `opencode` over ACP.

### Launch Thread 2 (Separate Engineering Post — `rw` CLI & Benchmark)

**Post 1** (Attach `docs/assets/benchmark-v13.svg`):
We also ship Repo Wizard's Rust context packer and 3-tool coding loop as a standalone headless CLI (`rw`).

On 76 paired tasks (`gpt-6.3-astra medium`, single rollout) vs stock Codex:
- Solved: 62/76 vs 60/76 (22/30 vs 22/30 held-out Python repos)
- Estimated USD (stated rates): -33.4% (-59.4% total tokens)
- Scorer verdict: `TIE_INCONCLUSIVE` (all-task p50 CI 0.745–1.048 crosses 0.90 ceiling)

Full data, sensitivity checks & caveats: https://github.com/Fanzzzd/repo-wizard/blob/main/docs/BENCHMARKS.md

### Launch Thread 3 (Side Launch — Repo Tarot)

**Post 1** (Attach `docs/assets/step5-tarot-light.png`):
Which file in your repo keeps breaking and which one hasn't been touched in months?

Repo Wizard turns your Git churn, import fan-in, and dormancy heuristics into 3 triage cards with 1-click SVG export.

---

## 5. 中文社区发布稿 (按渠道拆分)

### V2EX（分享创造）

**标题**：`做了个开源桌面工具，把两个 AI 的补丁并排看，按文件挑着用`

**正文**（附 `docs/assets/banner.png`）：

写代码用 AI 改复杂报错路径时，只看单份补丁很容易忽略它悄悄吞掉的边界条件。上面示例图里，两个模型都在修 `harness.rs` 里回滚失败被 `.ok()` 吞掉的问题：左边在报错里同时保留了回滚错误和原始测试报错 `{diag}`，右边用一行 `map_err` 写法却把原始测试报错丢掉了。

我做了开源桌面工具 Repo Wizard（Apache-2.0），通过 ACP 协议直接调用你本机已有的编程助手（`claude-agent-acp`、`codex-acp`、`gemini`、`goose`、`opencode`）：

1. 在 Patch Arena 里把同一个任务同时发给两个模型；一致的文件合并成 `Consensus`，有分歧的文件直接打开并排 A-vs-B 对比，不用拿两份 diff 自己对着 HEAD 脑补。
2. 按文件选好版本再进入风险优先的 Monaco Diff 审查页，逐文件应用或回滚。Patch Arena 在协议层请求只读能力（`writeTextFile: false`，不给终端权限），不会悄悄改盘；使用 `Run & Verify` 自动跑测试时会临时写盘并在失败后恢复。
3. 模型调用由你本机配置的提供方计费，两个模型并行确实会多花一次请求费用，适合风险高、值得要第二意见的改动。

想先看交互效果不用配模型，拉代码运行 `pnpm install && pnpm web:dev`，打开 `http://localhost:1420/?demo=1&view=arena&compare=src-tauri/src/harness.rs` 就能直接体验 A-vs-B 对比和流转到 Review。

仓库地址：https://github.com/Fanzzzd/repo-wizard

---

### 即刻 / 朋友圈

**配图**：`docs/assets/social-preview-zh-square.png`

**文案**：
回滚也失败了。左边 5 行，右边 2 行，你会合哪份？

我把 Repo Wizard 重新打磨了一版：同一个改动交给两个本地编程助手，一致的文件直接折叠，只把分歧拉进并排对比，逐个文件挑好版本审完再落盘。示例图里短写法看起来更干净，但悄悄吞掉了原始测试报错 `{diag}`。

项目完全开源（Apache-2.0）：https://github.com/Fanzzzd/repo-wizard

*(二次传播可单独配 `docs/assets/step5-tarot-light.png` 发帖："你仓库里改得最勤的是哪个文件？把 Git 提交历史和引用关系画成了三张考古卡片。")*

---

### 掘金 / 公众号（独立技术长文两篇）

1. **技术文章 A（面向 AI 工程与 Rust 读者）**：《两个模型改同一个文件，怎么挑出被吞掉的报错？以及一套 Rust 编码 Harness 的 76 题配对实测》
   - 上半篇讲桌面端 Patch Arena 的分歧聚类、规范化匹配的边界，以及按文件混选后必须重新跑回归测试的原因。
   - 下半篇独立讲无界面命令行 `rw` 的三处实测机制（首轮 43 ms 源码打包在 30 个盲测仓库上 19 次命中与 11 次漏掉的真实案例、离线搜索分组减少 43.6% 输出、KV 前缀连续性），并如实交代 76 题（52 个真实仓库切片为总 token 少 60.5%、按报告费率折算少 34.2%；全量 76 题为总 token 少 59.4%、折算少 33.4%）的 `TIE_INCONCLUSIVE` 延迟门禁与敏感性检验结果。
2. **技术文章 B（面向前端与 Tauri 读者）**：《把一个 Tauri 桌面应用从 React + Zustand 迁到纯 Effect UI，并把前端产物体积从 16 MB 压到 3.5 MB 的复盘》
   - 讲单状态机迁移、Monaco `editor.api` + Monarch 语法裁剪与 Rollup 循环分块 TDZ 踩坑实录、5 套暗/亮主题 WCAG AA 对比度修复。
