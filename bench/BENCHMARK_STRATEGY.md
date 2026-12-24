# Repo Wizard Benchmark Strategy and Unified Evaluation Architecture

Date: 2026-12-18
Status: Revised Strategy (Post Cross-Family Review, P0/P1 Hardened)
Scope: Multi-tier Docker-backed evaluation portfolio, unified harness specification (`bench/core/`), fail-closed statistical Pareto scoring, and red-team risk controls for Repo Wizard (`rw`).

## 1. Diagnosis of Current Evaluation Bottlenecks

Direct inspection of the repository and local evaluation host identifies four structural constraints that invalidate continuing single-benchmark loops on Terminal-Bench v4.1.0:

1. **Pool exhaustion and domain skew**: Terminal-Bench v4.1.0 contains 66 rolling tasks (63 CPU-only tasks). Rounds v5 through v9 consumed 44 of 63 CPU tasks. Once clean software engineering tasks ran out in v5-v6, v7-v9 drifted into FreeCAD mechanical drawings, proteomics/glycan biology, audio transcription, and PDE solvers. Those tasks test scientific and GUI scripting rather than Repo Wizard's target workload (fast, low-cost, multi-file real-repo editing, context retrieval, and patch application).
2. **Severe runner duplication**: The three external harnesses total 7,907 lines across `bench/{swe_race,swe_science,terminal_bench}` (3,691 lines in the three `runner.py` files alone):
   - [bench/swe_race/broker.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/broker.py) (961 LOC) and [bench/swe_race/uds_bridge.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/uds_bridge.py) (240 LOC) are imported via `sys.path` mutation from [bench/swe_science/runner.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_science/runner.py) (1,689 LOC) and [bench/terminal_bench/runner.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/terminal_bench/runner.py) (948 LOC).
   - Container lifecycle, macOS stdio-UDS relay, watchdog process reaping, route attestation, manifest freezing, receipt auditing, and replay grading are copy-pasted and have diverged. [bench/terminal_bench/runner.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/terminal_bench/runner.py#L421-L463) and [bench/terminal_bench/helper/main.rs](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/terminal_bench/helper/main.rs#L260-L338) use `prctl(PR_SET_CHILD_SUBREAPER)` plus a static musl fallback and `codex` support, whereas [bench/swe_race/runner.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/runner.py#L209-L240) and [bench/swe_science/runner.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_science/runner.py#L362-L393) retain an older Python-only watchdog and hardcode `opencode`.
3. **Host disk and OrbStack VM RAM ceiling**: Measured host hardware is Apple Silicon (`arm64`), 16 CPU cores, 128 GiB macOS host RAM, **40 GiB available disk** (98% used on `/System/Volumes/Data`), and **OrbStack Docker VM (`aarch64`, 16 vCPU, 15.7 GiB reported VM RAM)** executing `--platform=linux/amd64` images via Rosetta/emulation. Unpacking 10-17 GB OCI images hits the 12 GiB `disk_guard()` floor ([bench/terminal_bench/runner.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/terminal_bench/runner.py#L758-L759)), and running >=4 containers concurrently risks VM memory pressure inside 15.7 GiB.
4. **Slow feedback and weak statistical power**: Each 8-task Terminal-Bench wave runs 30-60 minutes while carrying a binomial standard error of 17.7 percentage points at $p=0.5$ (a 2-task flip swings solve rate by 25 pp). Meanwhile, the native local suite ([bench/README.md](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/README.md), [bench/tasks.jsonl](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/tasks.jsonl)) has 12 offline fixtures across Rust, TypeScript, and Python, but has no isolated Docker container contract or route-attested head-to-head broker integration.

---

## 2. Live Survey and Hard-Fact Matrix of Coding-Agent Benchmarks (Through Dec 2026)

Every entry reports verified primary-source facts from GitHub, Hugging Face, arXiv, and official lab publications. Fields without direct primary-source confirmation are marked `unverified`.

### 2.1 Master Comparison Table

| Benchmark | Latest Version / Release / License | Languages and Task Count (Contamination Resistance) | Capability Measured | macOS Apple Silicon Footprint (16c / 15.7 GiB VM / 40 GiB disk) | Public Frontier Baselines and Primary URLs | Sharpest Failure Mode / Gaming Risk |
| --- | --- | --- | --- | --- | --- | --- |
| **SWE-bench-Live** (Microsoft) | Continuous rolling (arXiv:2505.23419 May 2025; RepoLaunch arXiv:2603.05026 Mar 2026; Aug 2026 trajectory audit) / Harness: MIT; per-split dataset license: unverified (upstream repo licenses apply) | Separate splits: `SWE-bench-Live/SWE-bench-Live` (**Python only**); `SWE-bench-Live/MultiLang` (1,077 tasks, 431 repos across **8 non-Python languages**: C, C++, C#, Java, Go, JS, TS, Rust; **contains no Python**); `SWE-bench-Live/Windows`. Post-cutoff task counts per split must be verified against frozen dataset revision before promising rotation depth. | Multi-file real-repo bug fixing, cross-language navigation, patch generation, optional Windows PowerShell ops. | Per-task Docker images (`x86_64` primary; native `arm64`: unverified). RepoLaunch build-sharing cuts Docker storage 78%, still recommends fast SSD and 4 CPU / 16 GB RAM (up to 50-64 GB for heavy C++ repos). Requires size filter + wave pruning on 40 GiB disk. | Python verified splits: Claude Opus 4.5/4.6/5 + mini-SWE-agent ~75%-79%+. Exact `codex`, `opencode`, `aider` scores on `MultiLang`: unverified. [GitHub](https://github.com/microsoft/SWE-bench-Live), [Leaderboard](https://swe-bench-live.github.io/), [HF](https://huggingface.co/SWE-bench-Live), [arXiv:2505.23419](https://arxiv.org/abs/2505.23419), [arXiv:2603.05026](https://arxiv.org/abs/2603.05026) | `MultiLang` omits Python (must pair with Python split separately); heavy C++/Java containers risk OOM in 15.7 GiB VM; automated PR harvesting can retain underspecified issues. |
| **SWE-rebench / V2** (Nebius) | V1 May 2025 (arXiv:2505.20411); **V2** Feb 2026 / ICML 2026 (arXiv:2602.23866) / Dataset: CC-BY-4.0 (upstream repo licenses preserved) | Two distinct artifacts: `nebius/SWE-rebench-V2` (32,079 tasks across 20 languages, **includes historical 2024 examples**, not automatically post-cutoff) vs `nebius/SWE-rebench-leaderboard` (rolling monthly post-cutoff batches). Requires frozen dataset revision SHA + explicit `created_at` cutoff + per-row image verification. | Multi-language real-repo issue resolution, context localization, patch fidelity under standardized scaffolding. | Prebuilt Docker Hub images (`swerebench/sweb.eval.x86_64.*`) are `x86_64`-only (no official `arm64` builds; runs via Rosetta). Docs recommend >=120 GB free disk for bulk runs; requires size-filtered waves + immediate `rmi`. | Dec 2026 rolling splits: Claude Opus 4.6-4.8 ~65%-80%+ (scaffold-dependent); GPT-5.3 Codex/5.5/5.6, Gemini, Qwen tracked. Exact `opencode`, `aider` scores: unverified. [HF V2](https://huggingface.co/datasets/nebius/SWE-rebench-V2), [HF Leaderboard](https://huggingface.co/datasets/nebius/SWE-rebench-leaderboard), [Site](https://swe-rebench.com/), [arXiv:2505.20411](https://arxiv.org/abs/2505.20411), [arXiv:2602.23866](https://arxiv.org/abs/2602.23866) | Conflating `SWE-rebench-V2` (contains 2024 history) with `SWE-rebench-leaderboard` causes silent contamination; `x86_64` Rosetta overhead on compiled repos. |
| **SWE-bench Pro V2** (Scale AI) | **V2** released Sep 22, 2026 (V1 2025) / Dataset: CC-BY-4.0 (public split built on GPL/copyleft repos) | 1,865 total (41 repos): **V2 public split = 642 validated tasks** (11 repos: Python, Go, JS, TS; 89 retired, 391 repaired) + `HARD-51`; 858 held-out; 276 commercial. Copyleft + private split resists memorization. | Long-horizon multi-file enterprise PR engineering (often >100 LOC changed) under **locked Harbor verifier protocol**. | Fresh-sandbox OCI images (`ghcr.io/scaleapi/swe-bench_pro-v2:<id>`) + Harbor `v2/` task directories. Native `arm64` coverage and median image GiB: unverified. | Public standardized scaffold: GPT-5 / Muse Spark ~55%-62%; custom lab scaffolds (Claude Opus 5.5/Fable) up to 89.9%-93.0%; private/commercial subset drops below 15%-20%. `opencode`/`aider`: unverified. [GitHub](https://github.com/scaleapi/SWE-bench_Pro-os), [HF](https://huggingface.co/datasets/ScaleAI/SWE-bench_Pro) | OpenAI July 8, 2026 audit found ~30% of V1 public tasks broken and withdrew recommendation ([OpenAI audit](https://openai.com/index/separating-signal-from-noise-coding-evaluations/)). V2 repaired 391 tasks and moved to Harbor; independent post-V2 audit: unverified. |
| **SWE-bench Multilingual** (Princeton NLP) | 2025 release / Harness: MIT (upstream repo licenses for code) | 300 static tasks across 41-42 repos in 9 non-Python languages (C, C++, Go, Java, JS, PHP, Ruby, Rust, TS). Static historical PRs (moderate-high contamination risk). | Cross-language real-repo issue resolution and patch compliance outside Python. | Per-instance Docker containers (`x86_64` primary; full 9-language `arm64` parity and per-image GiB: unverified). Heavy compiled builds under Rosetta. | Frontier Claude 3.7+/Opus + SWE-agent/mini-SWE-agent lead; exact late-2026 `codex`, `opencode`, `aider` scores: unverified. [HF](https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual), [GitHub](https://github.com/SWE-bench/SWE-bench), [Site](https://www.swebench.com/) | Static historical corpus leaks into 2025-2026 weights; uneven difficulty across C/C++ vs JS/Rust. |
| **Multi-SWE-bench** (ByteDance Seed) | v1 Apr 2025 (arXiv:2504.02605, NeurIPS D&B) / Apache-2.0 | 1,632 curated tasks (+ Mini 400, Flash 300, Multi-SWE-RL 4,723+) across Java, TS, JS, Go, Rust, C, C++ (7 non-Python core languages). Static historical PRs. | Multi-language real-repo issue resolution, compiler/test feedback loops across 7 ecosystems. | Docker Hub `mswebench` per-instance images; >=120 GB Docker disk recommended for full pool (`arm64` support: unverified). | Early 2025-2026 runs with MopenHands / MSWE-agent / MagentLess ~11%-21%+ on full set. Late-2026 `codex`, `claude-code`, `opencode` scores: unverified. [GitHub](https://github.com/multi-swe-bench/multi-swe-bench), [arXiv:2504.02605](https://arxiv.org/abs/2504.02605) | Heavy Docker storage across 7 toolchains; pre-2025 cutoff increases memorization risk. |
| **SWE-bench Verified** (Princeton / OpenAI) | Aug 2024; **deprecated by OpenAI Feb 23, 2026** / Harness: MIT | 500 static Python tasks (pre-2024 historical PRs). **Severe contamination**. | Single-language Python bug-fix patching (legacy baseline only). | Moderate Python Docker images (`x86_64` + partial `arm64` community builds). | Saturated (>90% on late-2026 scaffolds). Deprecated for frontier eval. [OpenAI deprecation](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/), [HF](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) | OpenAI Feb 2026 audit proved verbatim gold-patch memorization across GPT-5.2, Claude Opus 4.5, Gemini 3 Flash Preview, plus 59.4% defective hard tests (35.5% overly strict, 18.8% unrequested specs). **Do not use.** |
| **Aider Polyglot** | Dec 21, 2024 (maintained in 2026 + Harbor `aider-polyglot`) / Apache-2.0 (harness; Exercism MIT/upstream tasks) | 225 hard Exercism tasks across 6 languages: Python, JS, Rust, Go, Java, C++. Static public tasks (contaminated for raw capability, useful for **edit/diff harness mechanics**). | Multi-language code editing, diff/patch format compliance, syntax accuracy, test-error repair (pass@2). | **Single immutable base image** (~450-800 MB for Python+JS/TS pilot; larger if adding Rust/Go/C++/Java-Gradle with offline dependency caches). Note: **Java track uses Gradle** (not Maven) and requires offline Gradle cache prewarming before `--network=none` execution. | `aider` leaderboard: frontier GPT-5 / Claude models reach up to ~88%. Official `codex`, `claude-code`, `opencode` scores: unverified. [Blog](https://aider.chat/2024/12/21/polyglot.html), [GitHub](https://github.com/Aider-AI/polyglot-benchmark), [Leaderboard](https://aider.chat/docs/leaderboards/) | Small-file exercises (1-3 files) do not stress large-repo retrieval; public Exercism solutions exist in pretraining corpora; Java Gradle fails offline unless prewarmed. |
| **LiveCodeBench (v6) / LiveCodeBench-Pro** | LiveCodeBench v6 (rolling 2026); Pro Jun 2025 (arXiv:2506.11928) / Apache-2.0 (dataset/code; arXiv paper license) | LCB: rolling LeetCode/AtCoder/Codeforces. **LCB-Pro**: 584 Olympiad/Codeforces/ICPC/IOI tasks (collected pre-Apr 25, 2025). Strong temporal contamination control. | Algorithmic reasoning, competitive programming synthesis, self-repair. | Lightweight containerized Python/C++ judge (<500 MB), seconds per task. | Model-centric; `codex`/`claude-code`/`opencode`/`aider` harness baselines: unverified. [GitHub](https://github.com/LiveCodeBench/LiveCodeBench), [HF](https://huggingface.co/datasets/livecodebench/code_generation_lite), [arXiv:2506.11928](https://arxiv.org/abs/2506.11928) | Zero multi-file editing, zero context packing, zero repo navigation. Poor proxy for Repo Wizard harness value. |
| **BigCodeBench** | Jun 2024 / ICLR (arXiv:2406.15877) / Apache-2.0 | 1,140 Python tasks (Hard subset: 148) spanning 139 libraries. Static 2024 set. | Practical single-function Python synthesis with multi-library API calls. | Single Python Docker image (~2-3 GB), fast execution. | Model-centric; agent harness baselines: unverified. [GitHub](https://github.com/bigcode-project/bigcodebench), [arXiv:2406.15877](https://arxiv.org/abs/2406.15877) | Python-only, single-function completion, static 2024 corpus; does not exercise Repo Wizard's multi-file patch/context engine. |
| **FeatureBench** (LiberCoders) | v1 Feb 2026 (arXiv:2602.10975) / MIT (harness; upstream repo licenses) | 200 full / 30 lite tasks across 24 real Python repos (3,825 pipeline Docker envs). Dynamic dependency-graph extraction (2026 release). | End-to-end multi-file feature implementation from spec while preserving `pass-to-pass` tests. | Per-task Docker images via `fb` CLI (exact median GiB and `arm64` support: unverified). Heavy on 40 GiB disk without wave cleanup. | Claude Opus agent setups resolve ~11%-12.5%; CLI natively supports `claude-code`, `codex`, OpenHands, mini-swe-agent. Exact `opencode`/`aider` scores: unverified. [GitHub](https://github.com/LiberCoders/FeatureBench), [arXiv:2602.10975](https://arxiv.org/abs/2602.10975) | Python-only; low absolute solve rates inflate relative variance on small slices. |
| **Commit0** | Dec 2024 (arXiv:2412.01769) / MIT | 54 core Python libraries (`Commit0-Lite` & `Commit0-All`). Static popular PyPI repos (high memorization risk). | Greenfield library implementation from API skeletons and long spec docs. | Per-repo Docker images (`arm64` support & disk total: unverified); slow iterative full-library tests. | Paper baselines (SWE-agent/Aider variants); late-2026 `codex`/`claude-code`/`opencode` scores: unverified. [GitHub](https://github.com/commit-0/commit0), [arXiv:2412.01769](https://arxiv.org/abs/2412.01769) | High PyPI memorization risk; greenfield skeleton-filling differs from incremental multi-file editing. |
| **SWE-Lancer (Diamond)** (OpenAI) | Feb 2025 (arXiv:2502.12115) / Eval code: MIT; upstream Expensify assets: mixed/unverified | 1,488 Upwork tasks on Expensify ($1M payout). Public `Diamond` split: originally 502 (237 IC + 265 Manager); maintained offline IC subset: 198 tasks. JS/TS/React Native + PHP/C++. | Economically weighted full-stack bug/feature IC tasks + engineering-manager proposal selection. | Single unified Docker image with full Expensify monorepo + Playwright browser E2E suite (exact GiB & `arm64` speed: unverified; known slow E2E runtime). | Paper baselines (GPT-4o / o1 / Claude 3.5); late-2026 `codex`/`claude-code`/`opencode`/`aider` Diamond scores: unverified. [GitHub](https://github.com/openai/SWELancer-Benchmark), [arXiv:2502.12115](https://arxiv.org/abs/2502.12115) | Single-monorepo (Expensify) over-specialization; browser E2E flakiness; managerial track is non-coding. |
| **RefactorBench** (Microsoft Research) | Mar 2025 / ICLR (arXiv:2503.07832); **archived / non-turnkey Docker** / Mixed OSS (BSD/MIT/Apache/GPLv3; paper CC-BY-4.0) | 100 handcrafted multi-file Python refactoring tasks (Django, Flask, FastAPI, Salt, etc.). Static 2025 set. | Stateful multi-hop reasoning and AST-verified multi-file refactoring. | No maintained turnkey prebuilt Docker verifier pool; requires custom container maintenance (`arm64`: unverified). **Excluded from ready-made Docker Tier 3.** | Paper baselines show low agent resolution; late-2026 `codex`/`claude-code`/`opencode`/`aider` scores: unverified. [GitHub](https://github.com/microsoft/RefactorBench), [arXiv:2503.07832](https://arxiv.org/abs/2503.07832) | Archived maintenance state; Python-only; AST assertions can reject valid alternate refactor layouts. |
| **SWE-EVO** (Fsoft-AIC) | Dec 2025 (arXiv:2512.18470) / MIT | 48 long-horizon release-evolution tasks on Python repos (scikit-learn, pydantic, Django, NumPy). Static late-2025 set. | Multi-step codebase evolution from release notes/SRS; partial-progress Fix Rate. | Per-task Docker containers (exact image GiB & `arm64` status: unverified). | Paper baselines; late-2026 `codex`/`claude-code`/`opencode`/`aider` scores: unverified. [GitHub](https://github.com/bdqnghi/SWE-EVO), [arXiv:2512.18470](https://arxiv.org/abs/2512.18470) | Very small pool (48 tasks, Python-only); multi-feature release diffs carry high variance. |
| **SWE-Compass** (Kuaishou / NJU) | Nov 2025 (arXiv:2511.05459) / License: unverified (open research framework) | 2,000 PR-derived tasks across 10 languages, 8 task types, 8 scenarios. Late-2025 cutoff. | Broad production-aligned software engineering across diverse languages and workflow types. | Automated Docker pull (`pull_docker.sh`); exact per-image GiB and `arm64` support: unverified. | Paper evaluated SWE-Agent and Claude Code; exact late-2026 `codex`, `opencode`, `aider` scores: unverified. [arXiv:2511.05459](https://arxiv.org/abs/2511.05459) (`Kwaipilot/SWE-Compass`) | Broad heterogeneous task mix dilutes diagnostic signal unless sliced; large multi-language Docker footprint. |
| **SWE-bench Multimodal v2** (Sep 2026) | **v2** released Sep 1, 2026 / Harness: MIT | 480 JS/web UI tasks with screenshots/diagrams (cleaned flaky v1 tests). | Visual UI/UX web debugging (image + JS/CSS/DOM codebases). | Docker + headless browser (`arm64` speed: unverified; medium-heavy). | Exact late-2026 `codex`/`claude-code`/`opencode`/`aider` v2 scores: unverified. [Site](https://www.swebench.com/), [GitHub](https://github.com/SWE-bench/SWE-bench) | Narrow frontend-visual JS domain; browser test flakiness. |
| **SWE-Quant** (Dec 2026) | Dec 2026 (arXiv:2612.21946) / License: unverified | 200 Python tasks across 12 quant-finance repos (95.5% from Sep-Dec 2026 commits; 26,847 tests). Very high freshness. | Numerical/statistical/financial correctness under fail-closed offline verification ("silent failures"). | Multi-container fail-closed Docker (`arm64` & GiB: unverified). | 19 frontier models across 8 families all <60% resolved; 72.0% silent quantitative/regression failures. Harness-specific `codex`/`claude-code`/`opencode`: unverified. [arXiv:2612.21946](https://arxiv.org/abs/2612.21946) | Narrow quantitative-finance Python domain; same domain-drift risk as SWE-bench Science. |
| **Terminal-Bench 2.0 / 4.1.0** (Laude / Harbor) | v2.0 Nov 7, 2025 (89 tasks); v2.1 May 2026 (89); v4.0 Aug 28, 2026 (66); **v4.1.0** Nov 9, 2026 (66 hardened) / Apache-2.0 | 66 rolling tasks in v4.1.0 (63 CPU; 44 already consumed by Repo Wizard v5-v9). High freshness (verifier-hardened Nov 2026). | End-to-end shell/CLI automation, debugging, systems ops, scientific scripting. | Heavy `linux/amd64` OCI images (10-17 GB unpacked on worst tasks); 30-60 min per 8-task wave on Apple Silicon OrbStack; hits 40 GiB disk ceiling. | v4.1 snapshot: Copilot Fusion 71.2%, GPT-6.3 Astra (`codex`) 68.2%, Opus 5.5/Fable 5.2 (`claude-code`) 65.8%, Gemini 4 Carbon (Antigravity CLI) 64.5%, Sonnet 5.5 (`claude-code`) 63.9%. `opencode`/`aider` v4.1: unverified. [Site](https://www.tbench.ai/), [Harbor](https://github.com/harbor-framework/harbor) | Tiny CPU pool (63 tasks) and severe domain drift outside software engineering (FreeCAD, proteomics, audio, PDEs). Use **Software/Systems subset only** as holdout. |
| **Repo Wizard Native Suite** (`bench/tasks.jsonl`) | Dec 2026 (in-repo) / Project license | 12 original offline fixtures (4 Rust, 4 TS, 4 Python; 12-14 files, ~2,000 LOC each) with held-out tests. Zero external contamination. | Context packing (BM25+PageRank), Skeleton compression, 4-tier patch application, multi-file refactor, verification traps. | Runs inside the single shared lightweight pilot Docker image (~450-800 MB for Python+TS; Rust tasks use an extended image with prewarmed `cargo`). Disposable per-arm containers, `--network=none`. | Internal `v0_baseline.json` (`opencode/deepseek-v4.1-flash-free`); no external frontier baselines. [bench/README.md](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/README.md), [bench/tasks.jsonl](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/tasks.jsonl) | Only 12 tasks (high variance); synthetic 2k-LOC apps cannot substitute for 50k-500k LOC real GitHub repos. |

---

## 3. Recommended 3-Tier Docker-Backed Portfolio for Repo Wizard (`rw`)

Security invariant across ALL tiers: **never execute `codex` (`sandbox_mode="danger-full-access"`) or `rw-loop` directly on the macOS host**, and **never share a running container across arms or tasks**. Every cell runs in a fresh disposable `--network=none` container with isolated `HOME`, minimal read-only mounts (`/opt/solver:ro`, `/opt/rw-transport/rw-guest-helper:ro`), identical outer CPU/RAM/PID limits for `stock` and `rw-loop`, and the unmodified host-side broker ([bench/swe_race/broker.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/broker.py)).

Default Docker concurrency on this host (OrbStack 15.7 GiB VM RAM, 40 GiB disk free) is **2** (`--concurrency 2`). Scale to 4 only after measuring peak expanded RAM and disk inside the 15.7 GiB VM.

### Tier 1: Fast Docker Dev Gate (3-8 min, <$1-$2/run, Concurrency 2->4, Single Shared ~450-800 MB Base Image)

Purpose: Immediate regression gate for `rw` edit tools, Auto-Cast context packing, Skeleton compression, prompt caching, and loop heuristics without per-task multi-GB OCI pulls.

- **Phase 1 Pilot (`bench/coding_pilot/`)**:
  - Uses ONE immutable shared Debian/Ubuntu base image ([bench/coding_pilot/Dockerfile](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/coding_pilot/Dockerfile), ~450-800 MB) prewarmed offline with Python 3 + `pytest`, Node.js 24 (native TS stripping + `tsx` + `vitest` + `typescript`), `git`, and `ripgrep`.
  - Runs disposable per-arm containers over two task sources:
    1. **Native Repo Wizard Multi-File Fixtures (`bench/tasks.jsonl`)**: Python (`py-01`..`py-04`) and TypeScript (`ts-01`..`ts-04`) immediately in the lightweight image (8 multi-file fixtures, 12-14 files each), expandable to 24 tasks and Rust/Go once an extended prewarmed image is built.
    2. **Aider Polyglot Exercises (`Aider-AI/polyglot-benchmark`)**: Python and JavaScript/TypeScript exercises immediately in the Phase 1 lightweight image (24-task dev slice + separate 24-task local holdout). Adding Rust, Go, C++, and Java requires an extended Tier 1 image where **Java uses Gradle** (not Maven) with prewarmed offline Gradle wrapper/dependency caches so `--network=none` passes reliably.
- **Pristine Grading**: After the solver exits, the supervisor extracts ONLY the unified diff (`git diff` -> `PatchArtifact`) from the disposable solve container, destroys it, spins up a brand-new `--network=none` container with an untouched copy of the base workspace + hidden tests, applies the patch, and runs double replay verification.
- **Why LiveCodeBench-Pro and BigCodeBench are excluded**: Single-file algorithmic/API puzzles do not exercise Repo Wizard's multi-file context packing, Skeleton mode, or diff engine.

### Tier 2: Primary Real-Repo Multi-Language Benchmark (20-35 min, Concurrency 2->4, Contamination-Resistant)

Purpose: Primary real-world repository benchmark replacing Terminal-Bench v4.1.0 as the main optimization loop.

- **Corrected Pool Composition (24 tasks per round, frozen dataset revisions + verified post-cutoff rows)**:
  - **Non-Python (16 tasks)**: Drawn from `SWE-bench-Live/MultiLang` (8 non-Python languages; target Rust, TypeScript, JavaScript, Go, plus optional Java/C++ within RAM/disk caps). Because `SWE-bench-Live/MultiLang` **contains no Python**, Python is sourced strictly from dedicated Python pools below.
  - **Python (8 tasks)**: Drawn separately from `SWE-bench-Live/SWE-bench-Live` (Python split) and/or `nebius/SWE-rebench-leaderboard` (rolling post-cutoff split). Do **not** blindly sample from `nebius/SWE-rebench-V2`, which contains historical 2024 tasks. Every admitted row must carry a frozen Hugging Face commit revision SHA, explicit `created_at > model_cutoff` metadata, and a verified per-row container image reference.
  - **Verified Pool Depth Policy**: Before locking multi-round rotation promises, `curate_wave.py` must count and log exact surviving post-cutoff, size-filtered (`<= 3.5 GiB` compressed), gold-patch-verified rows per language split.
- **Disk and VM RAM Discipline (40 GiB disk / 15.7 GiB VM)**:
  - Default `concurrency=2` (2 containers x 4 GiB max = 8 GiB peak VM RAM, leaving >7 GiB headroom inside OrbStack); scale to 4 only after empirical peak RAM/disk logging.
  - Pre-admit every task via **Zero-LLM Gold-Patch Smoke Gate** (`empty_patch -> reward == 0`, `gold_patch -> reward == 1`, verifier wall time < 180s under Rosetta, compressed image <= 3.5 GiB).
  - Wave-level image reclamation (`pull wave -> solve -> fresh-sandbox 2x grade -> docker image rm`, `disk_guard >= 12 GiB`).

### Tier 3: Cross-Benchmark Blind Holdout (Anti-Overfitting Milestone Gate)

Purpose: Unlocked only on frozen release candidates (never tuned against during development) to verify cross-domain generalization.

- **Slice 3A: `SWE-bench Pro V2` (16-24 tasks from the Sep 2026 642-task public split, including `HARD-51`)**:
  - Evaluated strictly through its **locked Harbor verifier protocol** (`v2/` task directories + `ghcr.io/scaleapi/swe-bench_pro-v2:<id>` fresh-sandbox re-grading) via a dedicated `HarborVerifierPlan` adapter. Do not flatten it into a generic SWE patch harness.
- **Slice 3B: `FeatureBench-Lite` (16-30 tasks)**:
  - Evaluates end-to-end multi-file feature implementation from spec while preserving `pass-to-pass` suites. (Archived `RefactorBench` is dropped from the turnkey Docker tier due to missing maintained prebuilt container infrastructure.)
- **Slice 3C: `Terminal-Bench 4.1.0` Software/Systems-Only Slice (remaining unused software/CLI/build tasks only, ~8-12 tasks)**:
  - Explicitly filtered by domain allowlist to exclude FreeCAD, proteomics/biology, audio transcription, and PDE tasks, preserving continuity with Challenge v5-v9.
- **Venue**: Run in pruned overnight waves at `concurrency=2` locally or offload to a remote `x86_64` Linux host when local disk stays below 60 GiB free.

### Portfolio Summary Matrix

| Tier | Benchmarks | Tasks / Run | Wall Time (c=2) | Est. Cost / Run | Concurrency | Container Model | Cadence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Tier 1 (Docker Dev Gate)** | `bench/tasks.jsonl` (Py+TS -> Py+TS+Rs+Go) + `Aider Polyglot` (Py+JS/TS -> 6-lang Gradle-prewarmed) | 16-32 | 3-8 min | $0.50-$2.00 | 2 (test 4) | 1 shared ~450-800 MB base image, disposable per-arm `--network=none` containers | Every harness PR / daily |
| **Tier 2 (Primary SWE)** | `SWE-bench-Live/MultiLang` (non-Py, 16) + `SWE-bench-Live` Python / `SWE-rebench-leaderboard` post-cutoff (8) | 24 (verified rotating) | 20-35 min | $6-$15 | 2 (scale to 4 after VM measurement) | Per-task OCI <=3.5 GiB compressed, wave-pruned | Weekly / major hypothesis |
| **Tier 3 (Blind Holdout)** | `SWE-bench Pro V2` Harbor (16-24) + `FeatureBench-Lite` (16-30) + `TB 4.1.0 SW` (8-12) | 40-66 | 60-150 min | $25-$60 | 2 local or 4-8 remote `x86_64` | Locked Harbor + fresh-sandbox OCI verifiers | Milestone / release freeze only |

---

## 4. Unified Benchmark Harness Architecture (`bench/core/` + Thin Adapters)

### 4.1 Broker Invariant Parity Contract (Hard Prerequisite)

Before extracting `bench/core/`, **do not rewrite or strip [bench/swe_race/broker.py](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/broker.py)**. All new runners (including the Phase 1 pilot in `bench/coding_pilot/`) MUST import `bench/swe_race/broker.py` and `bench/swe_race/uds_bridge.py` directly and lock these exact invariants with parity tests:

1. `strict_token_ceiling=True` pre-flight check preventing overrun on subsequent generations ([broker.py:818-830](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/broker.py#L818-L830)).
2. `reject_duplicate_generated=True` rejecting duplicate generated bodies with HTTP 409 ([broker.py:831-836](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/broker.py#L831-L836)).
3. Symmetric `data:image/*` inline image validation on **both** `rw-loop` and `stock` arms (permitting `data:image/*` only in `function_call_output` / `custom_tool_call_output`, rejecting external URLs and message-level images on both arms; [broker.py:617-620](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/broker.py#L617-L620), [broker.py:688-691](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/broker.py#L688-L691)).
4. 30-second active-generated drain on `Broker.stop()` so in-flight metering completes cleanly ([broker.py:536-537](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/swe_race/broker.py#L536-L537)).
5. Strict pre/post route attestation (`attest_route_evidence`, `route_digest`) and `rw-guest-helper` static-musl Python-free transport fallback ([bench/terminal_bench/helper/main.rs](file:///Users/klaus/Documents/Personal%20Projects/repo-wizard/bench/terminal_bench/helper/main.rs)).

### 4.2 Corrected Runner-Owned `DockerSession` and `BenchmarkAdapter` Seam

Ownership rules (fixing the raw-factory inversion):
- **`Runner`** owns every `DockerSession` (creating, isolating, attaching broker UDS/stdio relay, running watchdogs, stopping, and deleting disposable containers). Neither adapters nor solvers ever create containers or touch Docker sockets.
- **`BenchmarkAdapter`** receives a **live `DockerSession`** during `prepare_workspace` and `collect_artifact`, returns a typed `PatchArtifact` or `SnapshotArtifact`, and returns a sealed **`VerifierPlan`** declaring how the runner grades that artifact inside a fresh, network-disabled grading `DockerSession` (supporting in-image test commands, separate verifier images, or Harbor verifiers, each with explicit exit-code and output parsers).

```python
# bench/core/types.py
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Literal, Mapping, Sequence, Union

@dataclass(frozen=True)
class TaskSpec:
    id: str
    benchmark: str
    language: str
    prompt: str
    prompt_sha256: str
    workdir: str
    image: str                            # immutable base image or sealed sha256 digest
    compressed_bytes: int = 0
    cpus: int = 2
    memory_mb: int = 4096
    pids_limit: int = 512
    wall_limit_s: int = 600
    cmd_limit_s: int = 300
    verifier_limit_s: int = 300
    dataset_revision: str = ""            # frozen commit / HF revision SHA
    created_at: str = ""                  # ISO timestamp for contamination audit
    metadata: Mapping[str, object] = field(default_factory=dict)

@dataclass(frozen=True)
class WorkspaceState:
    task_id: str
    workdir: str
    base_commit: str
    base_tree: str

@dataclass(frozen=True)
class PatchArtifact:
    kind: Literal["patch"] = "patch"
    patch_bytes: bytes = b""
    patch_sha256: str = ""
    base_commit: str = ""

@dataclass(frozen=True)
class SnapshotArtifact:
    kind: Literal["snapshot"] = "snapshot"
    snapshot_image_id: str = ""
    parent_image_id: str = ""

SubmissionArtifact = Union[PatchArtifact, SnapshotArtifact]

@dataclass(frozen=True)
class VerifierResult:
    reward: Literal[0, 1]
    exit_code: int
    passed_tests: int | None = None
    failed_tests: int | None = None
    detail: str = ""

@dataclass(frozen=True)
class VerifierPlan:
    mode: Literal["in_image_cmd", "separate_verifier_image", "harbor_protocol"]
    verifier_image: str                   # fresh base image or dedicated verifier image
    workdir: str
    command: Sequence[str]
    timeout_s: int
    tests_sha256: str
    overlay_dir: Path | None = None       # hidden tests copied ONLY into fresh grading container
    parse_result: Callable[[int, bytes, bytes], VerifierResult] | None = None
    harbor_task_dir: Path | None = None   # used only when mode == "harbor_protocol"
```

```python
# bench/core/adapter.py
from pathlib import Path
from typing import Protocol, Sequence
from .types import SubmissionArtifact, TaskSpec, VerifierPlan, WorkspaceState

class DockerSession(Protocol):
    cid: str
    workdir: str
    def exec(self, argv: Sequence[str], *, cwd: str | None = None, stdin: bytes = b"", timeout_s: float = 300) -> tuple[int | None, bytes, bytes]: ...
    def copy_in(self, host_path: Path, guest_path: str) -> None: ...
    def read_file(self, guest_path: str) -> bytes: ...
    def commit_snapshot(self) -> str: ...

class BenchmarkAdapter(Protocol):
    name: str
    version: str

    def load_tasks(self, manifest_path: Path, task_ids: Sequence[str] | None = None) -> list[TaskSpec]: ...
    def prepare_workspace(self, task: TaskSpec, session: DockerSession, cache_dir: Path) -> WorkspaceState: ...
    def collect_artifact(self, task: TaskSpec, state: WorkspaceState, session: DockerSession, out_dir: Path) -> SubmissionArtifact: ...
    def verifier_plan(self, task: TaskSpec, artifact: SubmissionArtifact, cache_dir: Path) -> VerifierPlan: ...
    def release_task_assets(self, task: TaskSpec, cache_dir: Path) -> None: ...
```

### 4.3 Fail-Closed Pareto and Statistical Scoring Contract (`bench/coding_pilot/scorer.py` -> `bench/core/pareto.py`)

Every run is scored by a pure-stdlib fail-closed statistical engine with five explicit safeguards:

1. **Layer 0: Hard Validity Gates (any violation -> `INVALID`)**:
   - Zero `infra_errors`, 100% `usage_complete`, matched pre/post `route_digest`, clean broker request audit (`strict_token_ceiling`, `reject_duplicate_generated`, no unauthorized tools/images), and 100% double-replay agreement on fresh containers.
2. **Layer 1: Zero-Solve and Denominator Safety**:
   - **CPR and TPR are `None` (undefined) whenever `solves == 0`** (never divide by `max(1, solves)`).
   - **0-vs-0 NEVER wins**: If `solves_rw == 0 and solves_stock == 0`, or if neither arm reaches `min_solved_coverage` (default: at least `max(1, ceil(0.10 * N))` solves in at least one arm for superiority, and in **both** arms for noninferiority efficiency wins), the verdict MUST be `NO_SIGNAL` (or `INSUFFICIENT_COVERAGE`).
   - **Bootstrap zero-denominator guards**: Every paired bootstrap resample checks denominators (`stock_cost > 0`, `stock_tokens > 0`, `stock_p50_ms > 0`, and for CPR/TPR `solves_rw > 0 and solves_stock > 0`). Resamples with zero denominators are skipped and counted; if valid resamples < 95% of `n_boot`, the ratio CI is reported as `None` (`undefined`) rather than clamped or fabricated.
3. **Layer 2: Dual Pricing and Common-Solve Latency**:
   - Compute cost metrics under **both** rate cards:
     - `official_cached`: actual provider schedule (e.g., `gpt-6.3-astra`: uncached=8000, cached=400, cache_write=8000, output=40000, thinking=40000 nano-USD).
     - `logical_1x`: flat no-cache-discount schedule (uncached=1, cached=1, cache_write=1, output=4, thinking=4 per token, scaled to USD-equivalent units).
   - Flag `pricing_verdict_flipped = True` whenever the cost ratio crosses 1.0 between the two schedules.
   - Report **four latency statistics**: `p50_all_ms`, `p90_all_ms`, `p50_solved_ms`, and **`p50_common_solved_ms`** (median latency strictly over tasks where `y_rw == 1 and y_stock == 1`, eliminating fast-abort and difficulty-selection bias).
4. **Layer 3: Clear Separation of Exact McNemar Superiority vs Paired Noninferiority**:
   - **Exact two-sided McNemar test** on discordant pairs $(n_{10}, n_{01})$ tests formal accuracy superiority ($H_0: p_{10} = p_{01}$).
   - **Paired bootstrap 95% CIs** (10,000 task-level resamples, fixed deterministic seed) provide descriptive intervals for $\Delta R$, cost ratios, token ratios, and latency ratios. For $N < 30$, CIs are explicitly tagged `descriptive_small_n = True`.
   - **Predeclared Budget-Capped Promotion Verdicts**:
     - `WIN_SUPERIORITY`: `delta_r > 0`, exact McNemar $p < 0.05$, `solves_rw >= min_solved_coverage`, AND within predeclared max budget ceilings (`cost_ratio_official <= 1.50`, `cost_ratio_logical <= 1.50`, `p50_all_ratio <= 1.50`). If accuracy wins statistically but exceeds a ceiling, emit `ACCURACY_GAIN_OVER_BUDGET` (never `WIN`).
     - `WIN_EFFICIENCY`: `solves_rw >= min_solved_coverage` AND `solves_stock >= min_solved_coverage` (rules out 0-vs-0), paired noninferiority holds (`delta_r >= 0` and `boot_ci_lo(delta_r) >= -0.03`), BOTH pricing tables prove >=25% cost cut (`boot_ci_hi(cost_ratio_official) <= 0.75` and `boot_ci_hi(cost_ratio_logical) <= 0.75`), AND latency improves (`boot_ci_hi(p50_all_ratio) <= 0.90` and, if `common_solved >= 3`, `p50_common_solved_ratio <= 1.00`).
     - `LOSS`: exact McNemar $p < 0.05$ with `delta_r < 0`, OR `boot_ci_hi(delta_r) < 0`.
     - `NO_SIGNAL`: `solves_rw == 0 and solves_stock == 0`, or insufficient solved coverage.
     - `TIE_INCONCLUSIVE`: neither superiority, efficiency dominance, nor loss is established.
5. **Layer 4: Exploratory Repeats Discipline**:
   - Running `k=3` repeats only on discordant tasks is strictly labeled **exploratory diagnostics** (identifying flaky tests or seed noise). Discordant-only repeats MUST NEVER be pooled back into primary McNemar p-values or bootstrap CIs.

### 4.4 Phased Implementation Plan

- **Phase 1: Docker-Backed Coding Pilot (`bench/coding_pilot/`, ready now, zero edits to legacy runners)**
  1. Ship immutable lightweight Debian/Node24/Python3 image (`bench/coding_pilot/Dockerfile`, ~450-800 MB offline-prewarmed).
  2. Ship fail-closed statistical scorer (`bench/coding_pilot/scorer.py`) fixing all P0 scoring defects.
  3. Ship thin supervisor (`bench/coding_pilot/pilot.py`) importing `bench/swe_race/{broker.py,uds_bridge.py}` directly, using disposable `--network=none` per-arm containers (`--concurrency 2`), `PatchArtifact` diff extraction, and fresh-container double-replay grading over `bench/tasks.jsonl` and Aider Polyglot tasks.
  4. Verify offline with comprehensive unit tests (`bench/coding_pilot/test_pilot.py`) plus full regression check of existing `bench/{swe_race,terminal_bench,swe_science}` test suites.
  5. Once Challenge v9.0 exits: build the pilot image once, run `--smoke` (2 tasks), measure peak OrbStack VM RAM/disk, then run the full Phase 1 baseline (`rw-loop` vs `codex`).
- **Phase 2: `bench/core/` Extraction + Tier 2 Real-Repo Multi-Language Wave**
  1. Freeze parity tests over `bench/swe_race/broker.py`, then extract shared `bench/core/{broker,transport,sandbox,metrics,pareto,runner,adapter}.py`.
  2. Build `bench/scripts/curate_wave.py` enforcing frozen HF dataset revision SHAs, explicit `created_at > cutoff` filters, separate Python (`SWE-bench-Live` Python / `SWE-rebench-leaderboard`) and non-Python (`SWE-bench-Live/MultiLang`) sourcing, <=3.5 GiB image caps, and Zero-LLM Gold-Patch Smoke verification.
  3. Run Tier 2 Wave 1 (24 tasks, `concurrency=2`, wave image cleanup) and validate peak disk <14 GiB and VM RAM headroom.
- **Phase 3: Tier 3 Blind Holdout + Legacy Runner Retirement**
  1. Add locked Harbor adapter (`SWE-bench Pro V2` 642-task public + `HARD-51`), `FeatureBench-Lite` adapter, and domain-allowlisted `Terminal-Bench 4.1.0` Software/Systems adapter.
  2. Retire duplicated code in `bench/{swe_race,swe_science,terminal_bench}` only after 100% parity against archived test suites.

---

## 5. Red-Team Analysis: Top Ways This Portfolio Can Still Mislead Us

### Risk 1: Small-Sample Variance and Underpowered Decisions
- **Failure mechanism**: At $N=8$, binomial SE at $p=0.5$ is 17.7 pp (95% CI width ~60 pp); at $N=24$, SE is still 10.2 pp. Selecting the best of several small waves inflates apparent solve rate by +8-15 pp via winner's curse. Pooling discordant-only repeats into primary p-values further invalidates Type-I error control.
- **Cheapest mitigation**: Require $N \ge 24$ for Tier 2 directional checks and pooled $N \ge 48$ across two non-overlapping waves for promotion claims; keep discordant-only repeats strictly exploratory; rely on exact McNemar $p < 0.05$ for formal superiority and mark small-$N$ bootstrap CIs as descriptive.

### Risk 2: Model-Family, Tool-Schema, and Prefix-Cache Bias
- **Failure mechanism**: `rw-loop`'s 3-tool `inspect`/`edit`/`verify` schema and turn-by-turn context repacking can lose prompt-cache prefix hits compared to append-only `codex`, turning fewer raw tokens into a higher dollar bill on cached pricing tiers. Optimizing solely on `gpt-6.3-astra` can also regress `gemini-4-neon-high` or `opencode`.
- **Cheapest mitigation**: Gate Tier 1 on two model families (`gpt-6.3-astra` and `gemini-4-neon-high`), log `cache_hit_ratio` and `uncached_input_tokens` per cell, and require efficiency wins to hold on **both** official cached pricing and flat 1x logical pricing.

### Risk 3: Cost-Normalization Distortion, Upstream Task Defects, and VM Resource Exhaustion
- **Failure mechanism**: (a) Cache discount ratios (1/20 in `terminal_bench/runner.py` vs 1/10 in `swe_race/broker.py`) can reverse which arm looks cheaper. (b) OpenAI's 2026 audits documented 59.4% defective hard tests in SWE-bench Verified and ~30% broken tasks in SWE-bench Pro V1; uncurated `SWE-rebench-V2` also mixes 2024 historical rows. (c) Exceeding 15.7 GiB OrbStack VM RAM or 40 GiB disk free triggers OOM kills and Rosetta compile timeouts disguised as solver failures.
- **Cheapest mitigation**: Dual-rate-card sensitivity reporting (`pricing_verdict_flipped`), frozen HF revision + explicit `created_at` cutoff filtering, mandatory Zero-LLM Gold-Patch Smoke Gate (`empty -> 0`, `gold -> 1`, verifier <180s on target host), default `concurrency=2`, and `disk_guard >= 12 GiB` with wave-level `docker image rm`.
