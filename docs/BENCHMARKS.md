# Repo Wizard v13 Benchmark Report

This document records the paired evaluation of the standalone Rust coding harness (`rw v13`, SHA-256 `9c7265f8f6d45846b714c76b233914e10cffa219bc86bba760832f3ac27717e0`) against an unmodified stock coding agent (`codex` + `codex-code-mode-host`) on `gpt-6.3-astra` (`medium` reasoning effort).

![Repo Wizard v13 benchmark chart](./assets/benchmark-v13.svg)

## Protocol and Integrity Controls

- **Identical model and pricing**: Every cell across both arms ran `gpt-6.3-astra medium` behind the same accounting broker. Official-rate USD applies `$8.00 / 1M` uncached input tokens, `$0.40 / 1M` cached input tokens, and `$40.00 / 1M` output + reasoning tokens.
- **Single frozen binary**: All 76 `rw` cells ran one static-PIE `x86_64-unknown-linux-musl` binary (`9c7265f8f6d45846b714c76b233914e10cffa219bc86bba760832f3ac27717e0`).
- **Isolated grading and dual replay**: Every candidate patch was graded twice in fresh network-isolated verifier containers against identical hidden test suites (`304/304` dual-replay receipts agreed across all 152 cells).
- **Zero-overlap blind holdout**: All 52 Tier 2 tasks come from distinct 2026 repositories (`nebius/SWE-rebench-leaderboard` and `SWE-bench-Live/MultiLang`), partitioned with zero task or owner/repo overlap across Dev (`N=22`), Sealed Blind Batch B (`N=12`), and Sealed Blind Batch C (`N=18`). Every task passed zero-LLM empty-patch failure, dual gold-patch pass, and contamination checks prior to paid evaluation.

## Summary Results (`gpt-6.3-astra medium`)

| Split | N | `rw v13` Solved | `stock` Solved | Discordant (`n10/n01`) | Tango 95% NI (`>=-3pp`) | Tokens Ratio (`95% CI`) | Official USD Ratio (`95% CI`) | Common p50 Wall | p90 Wall (`rw` vs `stock`) |
|---|---:|---:|---:|---:|---|---|---|---|---|
| **Grand Portfolio (All Splits)** | **76** | **62/76 (81.6%)** | **60/76 (78.9%)** | **2 / 0** | **`-2.31pp` (PASS)** | **`0.406` (`-59.4%`, `[0.340, 0.486]`)** | **`0.666` (`-33.4%`, `[0.610, 0.727]`, `$14.48` vs `$21.73`)** | **`-15.0%`** (`[0.718, 0.946]`) | **`114.3s` vs `156.6s` (`-27.0%`)** |
| **All Real 2026 Repos (Tier 2)** | **52** | **38/52 (73.1%)** | **36/52 (69.2%)** | **2 / 0** | `-3.30pp` | **`0.395` (`-60.5%`, `[0.326, 0.478]`)** | **`0.658` (`-34.2%`, `[0.595, 0.728]`, `$12.00` vs `$18.23`)** | `-7.8%` | **`120.7s` vs `177.0s` (`-31.8%`)** |
| **Sealed Blind Holdout (B + C)** | **30** | **22/30 (73.3%)** | **22/30 (73.3%)** | **0 / 0** | `-11.35pp` | **`0.378` (`-62.2%`, `[0.278, 0.516]`)** | **`0.656` (`-34.4%`, `[0.558, 0.763]`, `$6.68` vs `$10.17`)** | `-5.9%` | **`118.6s` vs `167.3s` (`-29.1%`)** |
| Blind Batch B (Python) | 12 | 9/12 | 9/12 | 0 / 0 | `-24.25pp` | `0.318` (`-68.2%`) | `0.580` (`-42.0%`, `$2.58` vs `$4.46`) | `-22.0%` | `117.7s` vs `151.5s` (`-22.3%`) |
| Blind Batch C (Python) | 18 | 13/18 | 13/18 | 0 / 0 | `-17.59pp` | `0.428` (`-57.2%`) | `0.716` (`-28.4%`, `$4.09` vs `$5.71`) | `-15.9%` | `124.0s` vs `169.8s` (`-27.0%`) |
| Dev Tier 2 (Clean 14 + Unseen A 8) | 22 | 16/22 | 14/22 | 2 / 0 | `-7.13pp` | `0.416` (`-58.4%`) | `0.660` (`-34.0%`, `$5.32` vs `$8.06`) | `-5.5%` | `120.4s` vs `190.5s` (`-36.8%`) |
| Tier 1 Coding (Polyglot 16 + Native 8) | 24 | 24/24 | 24/24 | 0 / 0 | `-13.80pp` | `0.527` (`-47.3%`) | `0.709` (`-29.1%`, `$2.48` vs `$3.50`) | `-14.9%` | `47.0s` vs `61.5s` (`-23.6%`) |

## Version Progression on Fixed Dev Tier 2 (`N = 22`, `gpt-6.3-astra medium`)

| Harness Version | Solved | Total Tokens | Official USD | Delta vs Clean RC |
|---|---:|---:|---:|---|
| `Clean RC` | 14/22 | 2,877,499 | $6.040 | baseline |
| `v12 / v12.1` | 16/22 | 2,745,425 | $5.654 | +2 solves, -4.6% tokens, -6.4% USD |
| **`v13`** | **16/22** | **2,531,534** | **$5.321** | **+2 solves, -12.0% tokens, -11.9% USD** |

## Blind Holdout Mechanism Telemetry (`N = 30` Sealed 2026 Repos)

Measured from recorded `rw v13` trajectories across all 30 zero-overlap blind repositories:

- **Turn-0 source-prioritized context packing**: median `43 ms` (max `118 ms`); `19/30 (63.3%)` packed at least one gold production target on turn 0, `16/30 (53.3%)` ranked a gold target first, and `16/30` packed every gold production target upfront.
- **Lossless same-file search grouping**: `157/166` searches grouped (100% of non-empty results), cutting `198,987` UTF-8 bytes (`-43.6%`) and `56,562` offline `o200k_base` tokens (`-43.6%`) with `0/166` search, read, or list errors.
- **Edit accuracy and syntax rollback**: `29/30 (96.7%)` first-edit success, `49/51 (96.1%)` total edit batch success, and `2/2` syntax rollbacks recovered on the immediately following turn.
- **Prefix cache continuity**: `243/243` follow-up generations maintained KV prefix continuity (`min 99.897%`, `median 99.968%`, max prior-input deficit `3` tokens, `0` cache discontinuities).
- **Execution hygiene**: `0` verifier timeouts and `0` history compactions across all 30 blind runs.

## Statistical Caveats and Limits

We report these boundaries explicitly rather than overstating the headline numbers:

1. **Automated scorer label is `TIE_INCONCLUSIVE`**: `bench/coding_pilot/scorer.py` requires the 95% bootstrap CI upper bound of `p50_all_latency_ratio` to sit at or below `0.90` for `WIN_EFFICIENCY`. On `N=76`, `rw v13` cleared Tango noninferiority (`-2.31pp >= -3.0pp`), dual cost CI ceilings (`<= 0.75`), and common-solved median latency (`0.850`, CI `[0.718, 0.946]`), while `p50_all_latency_ratio` scored `0.837` with 95% CI `[0.745, 1.048]`.
2. **Blind holdout power**: Neither the `N=30` blind holdout (`[-11.35pp, +11.35pp]`) nor the `N=52` repository-only slice (`[-3.30pp, +12.98pp]`) establishes 3pp noninferiority on its own. With zero discordant pairs, clearing `-3pp` under this two-sided Tango score interval requires at least `N = 125` tasks.
3. **Sensitivity to one budget-limited stock run**: Both `rw`-only wins (`dbt-databricks-1428`, `rapid-mlx-289`) occurred in Dev Tier 2. On `rapid-mlx-289`, `stock` stopped at the shared 1.5M-token broker cap (32 generations, 1.43M tokens). Excluding that pair yields `61/75` vs `60/75` (Tango lower bound `-3.60pp`), while token (`-58.9%`) and official USD (`-32.6%`) reductions hold.
4. **Infrastructure replacements**: Two Tier 1 Polyglot tasks (`dot-dsl`, `forth`) used clean replacement pairs after upstream SSE transport timeouts at 600s; excluding both gives `60/74` vs `58/74` (Tango lower bound `-2.37pp`).
5. **Single-rollout scope**: Dual replays verify deterministic grading of each produced patch, not multi-seed variance across repeated solver rollouts.

## Reproducing Locally

Run the offline benchmark unit suites without Docker or API credentials:

```bash
python3 -B -m unittest discover -s bench/coding_pilot -p "test_*.py"
python3 -B -m unittest discover -s bench/swe_race -p "test_*.py"
python3 -B -m unittest discover -s bench/swe_science -p "test_*.py"
python3 -B -m unittest discover -s bench/terminal_bench -p "test_*.py"
```

Run the native Rust micro-benchmark (patch matching accuracy and context packing):

```bash
cargo run --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw -- bench micro
```

See [bench/BENCHMARK_STRATEGY.md](../bench/BENCHMARK_STRATEGY.md) and [bench/README.md](../bench/README.md) for the full containerized Tier 1 / Tier 2 / Tier 3 harness setup.
