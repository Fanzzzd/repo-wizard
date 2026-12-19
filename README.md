<div align="center">
  <img src="docs/assets/banner.png" alt="Repo Wizard" width="100%">
</div>

<div align="center">
  <br>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest">
    <img src="https://img.shields.io/github/v/release/Fanzzzd/repo-wizard?display_name=tag&sort=semver&style=flat-square" alt="Latest release">
  </a>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest">
    <img src="https://img.shields.io/github/downloads/Fanzzzd/repo-wizard/total.svg?style=flat-square" alt="Total downloads">
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="Apache-2.0 License">
  </a>
  <br><br>
  <a href="./docs/README.zh-CN.md">简体中文</a> ·
  <a href="./docs/BENCHMARKS.md">Benchmarks (N=76)</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a> ·
  <a href="./docs/OSS_LAUNCH_KIT.md">Launch Notes</a>
</div>

<br>

Repo Wizard is a **Rust + Effect UI desktop workbench** and a **standalone headless CLI coding harness (`rw`)** built on the same context-packing, patch-matching, and verification core.

Most AI coding tools push you into one of two failure modes: manual copy-paste out of browser chats, or an unsupervised agent burning a million tokens re-reading files and editing disk behind your back. Repo Wizard keeps two concrete workflows fast and auditable:

1. **Observatory Desktop App (Tauri v2 + pure Effect UI)**: Connect local ACP coding agents with read-only staging (`writeTextFile: false`), pack relevant source files with BM25 + PageRank or AST skeletons, race multiple models side by side in Patch Arena, and apply or revert changes atomically in Monaco Diff Review.
2. **Standalone `rw` Rust CLI (`--no-default-features --bin rw`)**: Run a bounded 3-tool coding loop (`inspect`, `edit`, `verify`) with a 43 ms Turn-0 source packer, lossless same-file search grouping, 9-runner failure diagnostic preservation, and KV prefix cache stability.

## Download & Instant Preview

Prebuilt desktop installers (macOS, Windows, Linux) and standalone `rw` CLI archives are published on the [GitHub Releases](https://github.com/Fanzzzd/repo-wizard/releases/latest) page.

<div align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest"><img alt="Download for macOS" src="https://img.shields.io/badge/Download-macOS-18181b?logo=apple&style=for-the-badge"></a>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest"><img alt="Download for Windows" src="https://img.shields.io/badge/Download-Windows-18181b?logo=windows11&style=for-the-badge"></a>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest"><img alt="Download for Linux" src="https://img.shields.io/badge/Download-Linux-18181b?logo=linux&style=for-the-badge"></a>
</div>

Want to inspect all five Observatory views in a regular browser without installing Tauri?

```bash
pnpm install && pnpm web:dev
# Open http://localhost:1420/?demo=1
```

## Benchmark Snapshot (`rw v13` vs Stock Agent)

We evaluated a single frozen `rw v13` static-PIE binary (`9c7265f8`) against an unmodified stock coding agent (`codex` + `codex-code-mode-host`) on `gpt-6.3-astra` (`medium`) across 76 paired containerized tasks: 24 Tier 1 coding tasks and 52 distinct 2026 open-source repositories, including a 30-repo zero-overlap blind holdout graded with 304 agreeing dual-replay receipts.

<div align="center">
  <img src="docs/assets/benchmark-v13.svg" alt="Repo Wizard v13 benchmark comparison" width="100%">
</div>

| Split (`gpt-6.3-astra medium`) | N | `rw v13` Solved | `stock` Solved | Tokens vs Stock | Official USD (`$8/$0.40/$40`) | p90 Wall Time |
|---|---:|---:|---:|---|---|---|
| **Grand Portfolio (All Splits)** | **76** | **62/76 (81.6%)** | 60/76 (78.9%) | **-59.4%** (`[0.340, 0.486]`) | **-33.4%** (`$14.48` vs `$21.73`) | **-27.0%** (`114.3s` vs `156.6s`) |
| **All Real 2026 Repos (Tier 2)** | **52** | **38/52 (73.1%)** | 36/52 (69.2%) | **-60.5%** (`[0.326, 0.478]`) | **-34.2%** (`$12.00` vs `$18.23`) | **-31.8%** (`120.7s` vs `177.0s`) |
| **Sealed Blind Holdout (Zero Overlap)** | **30** | **22/30 (73.3%)** | 22/30 (73.3%) | **-62.2%** (`[0.278, 0.516]`) | **-34.4%** (`$6.68` vs `$10.17`) | **-29.1%** (`118.6s` vs `167.3s`) |

**Measured mechanisms across the 30 blind repositories**:
- Turn-0 source-first packer ran in `43 ms` median (`118 ms` max) and hit at least one gold production file upfront on `19/30` repos (`16/30` ranked #1).
- Lossless same-file search grouping fired on `157/166` searches (100% of non-empty hits), cutting `56,562` offline `o200k_base` tokens (`-43.6%`) with zero path errors.
- Follow-up KV prefix continuity held across all `243/243` turns (`99.97%` median prior-input reuse, zero discontinuities).

**Scope and statistical caveats**: Pooled `N=76` passes Tango's 95% 3pp noninferiority bound (`-2.31pp >= -3.0pp`), while the automated scorer labels it `TIE_INCONCLUSIVE` because the all-task median latency 95% CI upper bound (`1.048`) exceeds its `0.90` ceiling (common-solved p50 latency is `-15.0%`, CI `[0.718, 0.946]`). Blind `N=30` alone is underpowered to establish a 3pp noninferiority margin (`[-11.35pp, +11.35pp]`), and both `rw`-only wins occurred in the 22-repo dev split (including one where stock hit the shared 1.5M-token cap). See [docs/BENCHMARKS.md](./docs/BENCHMARKS.md) for full sensitivity checks and reproduction commands.

## Observatory Desktop Workbench

### 1. Workspace, Auto-Cast Context & Closed-Loop `Run & Verify`
Open a repository, select focus files or let **Auto-Cast Context** rank production files and AST skeletons, pick any discovered local ACP agent (`opencode acp`, `claude-agent-acp`, `codex-acp`, `gemini --experimental-acp`, `goose acp`, or custom stdio), and run verified loops with live stage and token telemetry.

<div align="center">
  <img src="docs/assets/step1.png" alt="Repo Wizard Workspace and Harness v13 Inspector" width="100%">
</div>

### 2. Repo Constellation & Git Co-Change Graph
Inspect import gravity, churn hotspots, and hidden temporal co-change couplings (`P(B|A)`) across your repository, with keyboard-accessible nodes, collision-free labels, and one-click accomplice summoning.

<div align="center">
  <img src="docs/assets/step2.png" alt="Repo Constellation view" width="100%">
</div>

### 3. Multi-Model Patch Arena (ACP Duel)
Dispatch the same prompt concurrently to multiple models in read-only staging mode, cluster semantically identical proposals via language-aware canonical hashing (`Consensus N/N` vs `Disagreement`), compare models head to head in Monaco A-vs-B diff, and cherry-pick winning files into one review session.

<div align="center">
  <img src="docs/assets/step3-arena.png" alt="Multi-Model Patch Arena" width="100%">
</div>

### 4. Risk-First Atomic Diff Review & Local Entropy Scoring
Every change passes through a 4-tier matcher (Exact -> Indentation-Normalized -> Fail-Closed Fuzzy) with risk-first sorting, captured verification results, keyboard shortcuts (`j/k/a/r/d`), leave-one-out 3-gram entropy flagging for statistically unusual added lines, and per-file atomic backup and revert.

<div align="center">
  <img src="docs/assets/step4.png" alt="Risk-First Monaco Diff Review" width="100%">
</div>

### 5. Git Archaeology & 5 Accessible Light/Dark Themes
Surface volatile churn files, high-fan-in hubs, and stale modules as actionable triage cards with 1-click SVG poster export across 5 WCAG-checked themes (`Cornflower`, `Ember`, `Sage`, `Violet`, `Effect`) in both dark and light modes.

<div align="center">
  <img src="docs/assets/step5-tarot-light.png" alt="Repo Tarot Light Ember theme" width="100%">
</div>

## Standalone `rw` CLI

Build the headless Rust binary with zero GUI dependencies:

```bash
cargo build --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw
```

Common commands:

```bash
# Inspect version, Git status, and discovered local ACP agents (read-only)
rw --version
rw doctor --json

# Pack the most relevant production files & skeletons for a task into JSON
rw pack "Fix snapshot rollback error propagation in harness.rs" --repo . --budget 4800

# Run a bounded coding + verification loop against a local repository
rw run "Fix snapshot rollback error propagation" --repo . --verify "cargo test" --max-turns 2

# Run offline Rust patch-matching & context-packing micro-benchmarks
rw bench micro
```

Use `--` before any prompt that begins with `-` (`rw run -- -literal prompt`). `-h` and `--help` are side-effect-free on every subcommand.

## Tech Stack

- **Core & CLI**: Rust, Tauri v2, Tokio, `oxc_parser`, native JSON-RPC 2.0 ACP client, 4-tier patch engine
- **Frontend**: Pure Effect UI (`effect@4.2.1`, zero React/Zustand), TypeScript, Tailwind CSS v4, Vite 6
- **Editor**: Slimmed Monaco `editor.api` + Monarch syntax grammars (no unused IntelliSense worker bloat)
- **Verification**: Vitest + `@effect/vitest` (85 UI tests), Cargo Test + Clippy (247 lib + 7 `rw` CLI tests), Python benchmark unit suites (130 tests)

## Safety Note

Repo Wizard takes per-file snapshots before applying changes and enforces read-only staging for ACP agents by default (`writeTextFile: false`), so you review every edit before writing to disk. Always keep your repository under Git before running automated verification loops or bulk refactors.

## License

Licensed under the [Apache-2.0 License](./LICENSE). See [SECURITY.md](./SECURITY.md) for vulnerability reporting and [CONTRIBUTING.md](./CONTRIBUTING.md) for local development setup.
