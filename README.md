# Repo Wizard

Compare two coding agents' patches side by side, pick a version for each file, and review the combined diff before applying it.

[Download desktop](https://github.com/Fanzzzd/repo-wizard/releases/latest) · [Try the sample locally](#try-the-sample-locally) · [`rw` CLI](#rw-cli) · [Benchmarks](./docs/BENCHMARKS.md) · [简体中文](./docs/README.zh-CN.md)

<div align="center">
  <img src="docs/assets/banner.png" alt="Two sample fixes for harness.rs in Repo Wizard Patch Arena. Left keeps both rollback and original verify errors; right reports only the rollback error." width="100%">
</div>

*Sample workspace*: both patches report a failed rollback; only the left patch keeps the original verify error (`{diag}`).

## Why use Repo Wizard

1. **Spot the consequential disagreement in Patch Arena.** Send the same prompt to two local ACP agents (`claude-agent-acp`, `codex-acp`, `gemini --experimental-acp`, `goose acp`, or `opencode acp`). Files where proposals match collapse to `Consensus 2/2`; files where they differ open directly in a proposal-vs-proposal diff (`Compare A vs B`) so you do not have to mentally compare two separate diffs against HEAD.
2. **Pick by file, then review against disk before applying.** Choose A for one file and B for another. Patch Arena requests read-only ACP capabilities (`writeTextFile: false`, no terminal tool) so agents stage proposals instead of editing your tree directly. Selected files enter a risk-descending Monaco diff view with per-file `Apply` and `Revert` backed by a temporary snapshot.
3. **Pull in files that tend to change together.** Repo Constellation maps static imports alongside Git co-change history (in the sample workspace, `harness.rs` and `turns.ts` changed together in 14 commits) so you can add coupled files to context before asking an agent to edit.

## Try the sample locally

Inspect Patch Arena, Compare A vs B, in-memory Arena-to-Review staging, Constellation, and Tarot in a regular browser with zero provider setup:

```bash
pnpm install && pnpm web:dev
```

Open `http://localhost:1420/?demo=1&view=arena&compare=src-tauri/src/harness.rs` to jump straight to the rollback-error comparison, pick a version, and click **Review picks (2)**.

For live multi-agent runs on your own repositories, install the desktop app from [GitHub Releases](https://github.com/Fanzzzd/repo-wizard/releases/latest) (macOS, Windows, Linux) and configure at least one local ACP provider (each model call is billed by your configured provider).

## Visual Tour

### 1. Patch Arena: Consensus vs Disagreement
Run multiple models side by side (the trigger button inside Arena is labeled **Launch Wizard Duel**). Identical normalized variants group under `Consensus 2/2`; differing files flag `Disagreement` with a one-click **Compare A vs B** diff.

<div align="center">
  <img src="docs/assets/step1-arena.png" alt="Patch Arena showing Consensus 2/2 on turns.ts and Disagreement on harness.rs" width="100%">
</div>

### 2. Risk-First Diff Review
Every staged change passes through a 4-tier patch matcher (`Exact`, `Indentation-Normalized`, `Normalized`, and fail-closed `Fuzzy`), sorts highest risk first, auto-scrolls to the first changed hunk, and supports keyboard triage (`j`/`k` navigate, `a` apply, `r` revert, `d` split/inline). Finishing review keeps applied changes and releases the temporary backup.

<div align="center">
  <img src="docs/assets/step2-review.png" alt="Risk-first Monaco diff review showing harness.rs rollback error diff and verified status" width="100%">
</div>

### 3. Repo Constellation (Ghosts Lens)
Switch to **Ghosts** to highlight files that frequently change together in Git history even when static imports do not link them, then click **Summon Accomplices** to add them to your active context.

<div align="center">
  <img src="docs/assets/step3-constellation.png" alt="Repo Constellation Ghosts lens highlighting co-change arcs between harness.rs and turns.ts" width="100%">
</div>

### 4. Workspace, Auto-Cast Context & `Run & Verify`
Pick focus files manually or let **Auto-Cast Context** select source files and AST skeletons for your prompt. When `Auto-Verify` is armed in the Inspector, Repo Wizard runs a closed-loop edit + verify cycle (`Run & Verify`), temporarily writing candidate edits to execute your verification command and restoring on failure.

<div align="center">
  <img src="docs/assets/step4-workspace.png" alt="Repo Wizard Workspace showing harness.rs open in Monaco beside the Compose Inspector" width="100%">
</div>

### 5. Git Archaeology & 5 Accessible Light/Dark Themes
Repo Tarot summarizes high-churn files, high-fan-in hubs, and dormant modules using Git history heuristics across 5 WCAG-checked light and dark themes (`Cornflower`, `Ember`, `Sage`, `Violet`, `Effect`), with 1-click SVG poster export.

<div align="center">
  <img src="docs/assets/step5-tarot-light.png" alt="Repo Tarot light Ember theme showing churn, hub, and dormant file cards" width="100%">
</div>

## `rw` CLI

The same Rust context packer, patch engine, and verification loop also ships as a standalone headless binary (`rw`) with zero GUI dependencies.

### Install

Download the prebuilt `rw-<tag>-<target>` archive and `SHA256SUMS.txt` for macOS, Linux, or Windows from [GitHub Releases](https://github.com/Fanzzzd/repo-wizard/releases/latest), or build from source:

```bash
cargo build --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw
```

### Quick Start

Offline checks (no API keys or model calls):

```bash
rw --version
rw doctor --json
rw pack "How does Patch Arena choose a winner per file?" --repo . --budget 4800
```

Live runs:

```bash
# Default ACP mode (routes through local OpenCode ACP)
rw run "Fix snapshot rollback error propagation" --repo . --verify "cargo test" --max-turns 2

# Benchmarked 3-tool hybrid loop (inspect / edit / verify; keeps edits on disk by default)
rw run "Fix snapshot rollback error propagation" --repo . \
  --terminal-mode --responses-url http://127.0.0.1:8317/v1 --model gpt-6.3-astra
```

Use `--` before prompts starting with `-` (`rw run -- -literal prompt`). `-h` and `--help` are side-effect-free on every subcommand.

### CLI Benchmark Summary

In our author-run 76-task paired evaluation on `gpt-6.3-astra` (`medium`), the frozen `rw v13` CLI (`--terminal-mode`) matched stock Codex's solve rate (`62/76` vs `60/76`; identical `22/30` on zero-overlap held-out Python repos) while using **59.4% fewer total tokens** and **33.4% lower estimated USD** at stated rates (`$14.48` vs `$21.73`). All `152/152` grading pairs agreed.

This evaluation tested the headless CLI only (single model, single rollout per task). Our automated scorer's overall verdict is **`TIE_INCONCLUSIVE`** because the all-task median latency ratio (`0.837`, 95% CI `[0.745, 1.048]`) crosses its `0.90` ceiling, and excluding one budget-capped stock run in dev drops pooled noninferiority below the 3pp margin. See [docs/BENCHMARKS.md](./docs/BENCHMARKS.md) for full tables, mechanism telemetry (43 ms median Turn-0 pack, 43.6% offline search grouping reduction, 99.97% median prefix reuse), sensitivity checks, and reproduction steps.

## Safety Note & Trust Boundary

- **Patch Arena**: requests read-only ACP capabilities (`writeTextFile: false`, no terminal tool) so compliant agents return proposals for review rather than mutating disk. Protocol capability flags are not an OS sandbox for untrusted binaries.
- **Diff Review**: snapshots target files before applying edits so you can revert per file during review; clicking **Finish Review** releases the temporary backup.
- **`Run & Verify` / `rw run --terminal-mode`**: executes your configured verification command and writes edits to test them. Keep repositories under Git before running automated verification loops.

## Tech Stack & Contributing

- **Desktop & Core**: Rust, Tauri v2, Tokio, `oxc_parser`, native JSON-RPC 2.0 ACP client, 4-tier patch engine
- **Frontend**: Pure Effect UI (`effect@4.2.1`, zero React/Zustand), TypeScript, Tailwind CSS v4, Vite 6, slimmed Monaco `editor.api` + Monarch grammars
- **Checks**: Vitest + `@effect/vitest` (86 UI tests), Cargo Test + Clippy (247 lib + 7 `rw` CLI tests), 4 offline Python benchmark suites (130 tests)

Licensed under [Apache-2.0](./LICENSE). See [CONTRIBUTING.md](./CONTRIBUTING.md) for local development and [SECURITY.md](./SECURITY.md) for vulnerability reporting.
