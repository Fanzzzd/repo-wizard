<div align="center">
  <img src="docs/assets/banner.png" alt="Repo Wizard Logo">
  <h1>Repo Wizard</h1>
</div>

<div align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest">
    <img src="https://img.shields.io/github/v/release/Fanzzzd/repo-wizard?display_name=tag&sort=semver" alt="Latest release">
  </a>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest">
    <img src="https://img.shields.io/github/downloads/Fanzzzd/repo-wizard/total.svg" alt="Total downloads">
  </a>
</div>

<br>

[Read in Chinese (中文)](./docs/README.zh-CN.md)

> [!NOTE]
> This project is under active development. Issues and PRs are welcome!

---

## Download

You can download the latest version for macOS, Windows, and Linux from the GitHub releases page.

<div align="center">
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest"><img alt="Download for macOS" src="https://img.shields.io/badge/Download%20for-macOS-blue?logo=apple&style=for-the-badge"></a>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest"><img alt="Download for Windows" src="https://img.shields.io/badge/Download%20for-Windows-blue?logo=windows11&style=for-the-badge"></a>
  <a href="https://github.com/Fanzzzd/repo-wizard/releases/latest"><img alt="Download for Linux" src="https://img.shields.io/badge/Download%20for-Linux-blue?logo=linux&style=for-the-badge"></a>
</div>
<br>

Tired of the tedious and error-prone copy-paste dance when applying AI-generated code changes? Repo Wizard is your professional AI programming assistant, designed to safely and efficiently bridge the gap between AI suggestions and your local codebase.

It helps you use any language model to apply complex, multi-file code changes to your project in a fully controllable and reviewable way.

## What's New: EvoKit Research Kernel & SOTA Alchemy

Repo Wizard is governed by [EvoKit v2](./evo) (`.evo.toml` + `evo/` store with 26 records: 9 primary-source research leads, 3 SOTA baselines, and 11 tracked ideas) and upgraded with paper-backed mechanisms:

- **Native Effect UI 4.2 + `@effectcn/*` Observatory Interface**: Rebuilt without React or Zustand onto pure `effect/ui` (`Html.component`, `UiSchema.TaggedEnum`, `Command`, `Subscription`, `Mount.makeStream` for Monaco, `@effect/ui-devtools` + `HtmlPlay` tests) and `@effectcn/*` Tailwind v4 components with 5 live themes (`Cornflower`, `Ember`, `Violet`, `Sage`, `Effect`) and synced Dark/Light Monaco palettes.
- **Global Command Palette (`⌘K`) & Above-the-Fold Workspace**: Instant fuzzy jump to files, views, Spellbook spells, `Auto-Cast Context`, themes, ACP providers, and Wizard Duel from the keyboard, paired with an uncluttered 5-cluster top bar and zero-scroll prompt composer.
- **Native Rust ACP (Agent Client Protocol) Client (`IDEA-008`)**: Auto-discovers local ACP agents (`opencode acp`, `claude-agent-acp`, `codex-acp`, `gemini --experimental-acp`, `goose acp`, plus custom stdio commands), probes live model catalogs via `initialize` + `session/new`, and streams responses straight into Compose or concurrently into the Multi-Model Patch Arena (**ACP Wizard Duel**) while enforcing read-only staging (`writeTextFile: false`, rejecting write/shell permissions so every edit goes through atomic Diff Review).
- **Repo Tarot Reading, Git Archaeology & 1-Click Shareable SVG Poster (`IDEA-009`, `IDEA-010`, `L-009`)**: Scans recent Git commit history to detect volatile source-code churn hotspots ("Bosses"), hidden temporal co-change coupling (`P(B|A)`), and dormant files, turning live telemetry into a 3-Card bespoke procedural SVG **Past / Present / Future** Tarot spread with 1-click raid/audit/excavation casting and 1200x630 shareable SVG poster export.
- **Interactive Repo Constellation (3 Lenses)**: Flip the canvas into a jewel-toned, collision-free SVG star-map with **Gravity**, **Hotspots**, and **Ghosts** (volcanic halos + animated magenta Co-Change Ghost Beams + `Summon Accomplices`) lenses, 8-slot star-avoidance top-layer labels, duplicate basename disambiguation, and sector filters.
- **Live Streaming ACP Wizard Duel & Head-to-Head A-vs-B Disagreement Diff (`L-006`)**: Auto-binds distinct live ACP models for concurrent streaming runs, clusters semantically identical patches via language-aware canonical hashing (`Consensus N/N` vs `Disagreement (N)`), opens a side-by-side **Monaco A-vs-B Diff** directly comparing two models' proposals before cherry-picking winners, and feeds selections into Risk-First Diff Review.
- **Arcane Workshop Launchpad, Spellbook & Audio FX (`IDEA-011`)**: Welcome Launchpad linking Constellation, Tarot, and 6 one-click Spellbook recipes (`Bug Exorcism`, `Refactor Scalpel`, `Test Forge`, `SOTA Alchemy`, `Architecture Roast`, `Codebase Lore`), plus synthesized Web Audio chime/combo effects and Review Combo streaks.
- **Resilient 4-Tier Patch Engine & Unified Diff (`udiff` / `udiff-h`)** (`L-004`, `S-001`): Supports `SEARCH/REPLACE`, `Whole File`, Aider-style file headings, standard `diff --git` / `@@ -a,b +c,d @@`, and headerless `@@` hunks with Exact -> Indentation-Normalized -> Fail-Closed Fuzzy matching (`>=85%` similarity, `>=0.08` uniqueness margin per blacklist `P-01`).
- **Auto-Cast Context (BM25 + PageRank Fusion) & Dependency Summon** (`L-001`, `S-002`): Describe what you want and click **Auto-Cast Context** to summon core **Full** files plus 1-hop **Skeleton** dependencies, or use **Summon Deps** from any selected seed files.
- **Structural Skeleton Compression** (`L-003`, `S-003`): Toggle per-file **Skeleton Mode** to keep imports, types, structs, and signatures while collapsing bodies (cutting background context tokens by ~40–75%).
- **Token Cauldron, Lost-in-the-Middle U-Ordering & Format Advisor** (`L-002`, `L-005`): Code+CJK-calibrated token gauge, U-shaped primacy/recency file ordering, and adaptive `Whole` / `Diff` / `Unified` format advice.
- **Multi-Model Patch Arena ("ACP Wizard Duel") & Canonical Consensus** (`L-006`): Auto-binds distinct live ACP models for concurrent head-to-head runs, clusters semantically identical patches via language-aware canonical hashing (`Consensus N/N`), displays verdicts, and cherry-picks winning files into one atomic review session.
- **Anti-Fatigue Risk-First Review & Local 3-gram Entropy "Curse Meter"** (`L-007`, `L-008`): Sorts review files highest-risk first and scores newly added AI code lines with an out-of-sample leave-one-line-out local 3-gram cross-entropy model to flag statistically alien lines.
- **Built-in EvoKit Research Grimoire & Quips/SFX Toggles**: Inspect `evo/` records directly in-app and toggle witty wizard quips and Web Audio SFX ON/OFF from the header.

## Why Repo Wizard? Beyond Autonomous AI Agents

Unlike fully autonomous AI agents that can feel like a black box, Repo Wizard puts you firmly in the driver's seat. It embraces a **human-in-the-loop** philosophy where control belongs to the user, not the AI.

-   **Full Control**: You decide which files provide context. You write the instructions. You review every single change.
-   **Deep Understanding**: The side-by-side diff view ensures you understand the implications of every line of code before it's applied. No surprises.
-   **Unparalleled Efficiency**: Instead of applying one change at a time, Repo Wizard lets you send multiple change requests to the LLM at once. You can issue the same prompt multiple times to quickly compare results, or request several different modifications simultaneously. No more waiting for an agent to apply changes one-by-one, only to start over when you find a problem.

## Quick Start & Core Workflow (ACP-First)

Here’s how you can go from an idea to reviewed, atomically applied code in minutes — without manual copy-paste:

**1. Load Project & Build Context**
Open your local project. Select focus files manually, click **Auto-Cast Context** (BM25 + PageRank) from your prompt, use **Summon Deps**, or pick files visually from the **Repo Constellation** star-map. Toggle **Skeleton Mode** on supporting files to cut token load.

**2. Connect an ACP Provider & Cast**
Click **ACP** in the header to verify auto-discovered local agents (`opencode acp`, `claude-agent-acp`, `codex-acp`, `gemini --experimental-acp`, `goose acp`, or any custom stdio ACP command) and probe live models. Write your instructions in **Compose** and click **Cast Patch via ACP** (or run multiple models concurrently in **ACP Patch Arena**).

> Manual copy-paste (`Legacy clipboard`) remains available as a collapsed fallback drawer at the bottom of Compose and inside each Arena contestant's `Raw` drawer.

**3. Review & Apply Atomically**
Repo Wizard enforces read-only staging (`writeTextFile: false`, rejecting write/exec permissions) so ACP agents return patches instead of silently mutating disk. Inspect each change in Monaco's side-by-side diff view with **Risk-First** sorting, **Match Confidence**, and **Local Entropy Curse Meter** telemetry, then apply or revert atomically.

## A Note from the Developer

Repo Wizard was born out of a personal need and developed at a rapid pace, with extensive use of AI-assisted coding. This means:

-   **Platform Stability**: I primarily develop on macOS. While it has been tested on Windows, you may encounter more unforeseen bugs on Windows or Linux. If you do, please **open an issue**! I'm committed to fixing them as quickly as possible.
-   **Help is Welcome**: While currently a personal project, I'm considering applying for a dedicated GitHub organization in the future to expand its reach. If you're interested in the project, please consider contributing! Check out our [contributing guide](./CONTRIBUTING.md).

> [!WARNING]
> **Please, please, please back up your code!**
> Use Git or simply copy your project to a safe place before using Repo Wizard extensively. While I've never experienced it corrupting a codebase, who knows when a weird bug might happen. Your code is precious—protect it.

## Tech Stack

- **Core**: Rust, Tauri v2, Native JSON-RPC 2.0 ACP Client
- **Frontend**: Effect UI (`effect@4.2.1`), `@effectcn/*`, TypeScript 7, Vite 6
- **UI & Styling**: Tailwind CSS v4, Lucide Icons, EffectCN Themes (Dark + Light)
- **Code/Diff Viewer**: Monaco Editor (imperative `Mount.makeStream` bridge)
- **Testing & DevTools**: Vitest, `@effect/vitest`, `@effect/ui-devtools`, Cargo Test + Clippy