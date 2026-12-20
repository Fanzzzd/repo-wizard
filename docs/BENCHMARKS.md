# Repo Wizard `rw v13` CLI Benchmark Report

We compared the frozen `rw v13` CLI in `--terminal-mode` with unmodified stock Codex CLI on 76 paired tasks using `gpt-6.3-astra` at medium reasoning effort.

This author-run study covers the CLI only, with one rollout per arm per task. The 30 held-out Python repositories are part of the 76 tasks.

![rw v13 solved 62 of 76 tasks and stock Codex solved 60. Both solved 22 of 30 held-out tasks. The median wall-time ratio’s 95% interval reached 1.048, above the 0.90 ceiling. Verdict TIE_INCONCLUSIVE.](./assets/benchmark-v13.svg)

Both extra solves occurred in development. Dropping one token-capped stock run moves the pooled lower bound from −2.31 to −3.60 percentage points, outside the −3 point margin.

The figure shows approximate, rounded values. Each violet dot marks the ratio of `rw` to stock for that metric. The gray tick marks stock at 1.0. The interval below covers the all-task median wall-time ratio.

## Protocol and Controls

We recorded the SHA-256 digests of the evaluated binaries.

- `rw v13` (static-PIE `x86_64-unknown-linux-musl`) · `9c7265f8f6d45846b714c76b233914e10cffa219bc86bba760832f3ac27717e0`
- `codex` · `3a06dba71debee8e224a2456767df20081b94478eae5341af05a8ba5f132885f`
- `codex-code-mode-host` · `474a5207b4124f527318bf391460727269e56a9654238f412009926824e62052`

- **Identical model and accounting**: Both arms ran `gpt-6.3-astra medium` behind the same accounting broker. Estimated USD uses stated rates of `$8.00 / 1M` uncached input tokens, `$0.40 / 1M` cached input tokens, and `$40.00 / 1M` output + reasoning tokens (actual provider invoices are not available).
- **Single frozen candidate binary**: All 76 `rw` cells ran one static-PIE binary (`9c7265f8...`) invoked in `--terminal-mode` (`inspect`, `edit`, `verify` tools, 4,800-token pack flag with 1,200-token large-repo Turn-0 body cap).
- **Isolated deterministic grading**: Each of the 152 produced patches was graded twice inside fresh network-isolated verifier containers against identical hidden test suites. All `152/152` grading pairs agreed (identical reward, patch digest, test digest, and verifier image).
- **Zero-overlap held-out split**: All 52 Tier 2 tasks come from distinct 2026 repositories (`nebius/SWE-rebench-leaderboard` and `SWE-bench-Live/MultiLang`) with zero task or owner/repo intersection across Dev (`N=22`), Held-out Batch B (`N=12`), and Held-out Batch C (`N=18`). Every task passed zero-LLM empty-patch failure, dual gold-patch pass, and contamination checks before paid runs.

## Summary Results (`gpt-6.3-astra medium`)

| Split | N | `rw v13` Solved | `stock` Codex Solved | Discordant (`n10/n01`) | Tango 95% NI (`>=-3pp`) | Tokens Ratio (`95% CI`) | Estimated USD Ratio (`95% CI`) | Common p50 Wall | p90 Wall (`rw` vs `stock`) |
|---|---:|---:|---:|---:|---|---|---|---|---|
| **All 76 Paired Tasks** | **76** | **62/76 (81.6%)** | **60/76 (78.9%)** | **2 / 0** | **`-2.31pp` (PASS)** | **`0.406` (`-59.4%`, `[0.340, 0.486]`)** | **`0.666` (`-33.4%`, `[0.610, 0.727]`, `$14.48` vs `$21.73`)** | **`-15.0%`** (`[0.718, 0.946]`) | **`114.3s` vs `156.6s` (`-27.0%`)** |
| **All 52 Real 2026 Repos (Tier 2)** | **52** | **38/52 (73.1%)** | **36/52 (69.2%)** | **2 / 0** | `-3.30pp` | **`0.395` (`-60.5%`, `[0.326, 0.478]`)** | **`0.658` (`-34.2%`, `[0.595, 0.728]`, `$12.00` vs `$18.23`)** | `-7.8%` | **`120.7s` vs `177.0s` (`-31.8%`)** |
| **30 Held-Out Python Repos (B + C)** | **30** | **22/30 (73.3%)** | **22/30 (73.3%)** | **0 / 0** | `-11.35pp` | **`0.378` (`-62.2%`, `[0.278, 0.516]`)** | **`0.656` (`-34.4%`, `[0.558, 0.763]`, `$6.68` vs `$10.17`)** | `-5.9%` | **`118.6s` vs `167.3s` (`-29.1%`)** |
| Held-out Batch B (Python) | 12 | 9/12 | 9/12 | 0 / 0 | `-24.25pp` | `0.318` (`-68.2%`) | `0.580` (`-42.0%`, `$2.58` vs `$4.46`) | `-22.0%` | `117.7s` vs `151.5s` (`-22.3%`) |
| Held-out Batch C (Python) | 18 | 13/18 | 13/18 | 0 / 0 | `-17.59pp` | `0.428` (`-57.2%`) | `0.716` (`-28.4%`, `$4.09` vs `$5.71`) | `-15.9%` | `124.0s` vs `169.8s` (`-27.0%`) |
| Dev Tier 2 (Clean 14 + Unseen A 8) | 22 | 16/22 | 14/22 | 2 / 0 | `-7.13pp` | `0.416` (`-58.4%`) | `0.660` (`-34.0%`, `$5.32` vs `$8.06`) | `-5.5%` | `120.4s` vs `190.5s` (`-36.8%`) |
| Tier 1 Coding (Polyglot 16 + Native 8) | 24 | 24/24 | 24/24 | 0 / 0 | `-13.80pp` | `0.527` (`-47.3%`) | `0.709` (`-29.1%`, `$2.48` vs `$3.50`) | `-14.9%` | `47.0s` vs `61.5s` (`-23.6%`) |

## Version Progression on Fixed Dev Tier 2 (`N = 22`, `gpt-6.3-astra medium`)

| Harness Build | Solved | Total Tokens | Estimated USD | Change vs Clean RC |
|---|---:|---:|---:|---|
| `Clean RC` | 14/22 | 2,877,499 | $6.040 | baseline |
| `v12 / v12.1` | 16/22 | 2,745,425 | $5.654 | +2 solves, -4.6% tokens, -6.4% USD |
| **`v13`** | **16/22** | **2,531,534** | **$5.321** | **+2 solves, -12.0% tokens, -11.9% USD** |

## Mechanism Telemetry Across the 30 Held-Out Python Repos

These observations describe the recorded `rw v13` trajectories; no controlled ablation assigned the full cost delta to any single mechanism:

- **Turn-0 source-prioritized packing**: median `43 ms` (max `118 ms`); included at least one gold production file on `19/30 (63.3%)` tasks (`16/30` ranked first) and missed all gold production files on `11/30`.
- **Offline search-grouping reduction**: `157/166` searches grouped (100% of non-empty hits), reducing displayed output by `198,987` UTF-8 bytes (`-43.6%`) and `56,562` offline `o200k_base` tokens (`-43.6%`) relative to flat line-per-hit expansion, with `0/166` search, read, or list failures.
- **Edit accuracy and syntax rollback**: `29/30 (96.7%)` first-edit success, `49/51 (96.1%)` total edit batch success, and `2/2` syntax rollbacks recovered on the immediately following turn.
- **Follow-up KV prefix continuity**: across all `243/243` follow-up calls, cached input stayed within 3 tokens of the prior turn's input (`min 99.897%`, `median 99.968%`, `0` discontinuities). Whole-run cached fraction was `86.4%` vs `92.2%` on stock because smaller `rw` contexts have a higher share of new tokens per turn.
- **Execution hygiene**: `0` verifier timeouts and `0` history compactions across all 30 held-out runs.

## Statistical Caveats and Limits

1. **Automated scorer verdict is `TIE_INCONCLUSIVE`**: `bench/coding_pilot/scorer.py` requires the 95% bootstrap CI upper bound of `p50_all_latency_ratio` to sit at or below `0.90` for `WIN_EFFICIENCY`. On `N=76`, `rw v13` cleared Tango noninferiority (`-2.31pp >= -3.0pp`), both cost CI ceilings (`<= 0.75`), and common-solved median latency (`0.850`, CI `[0.718, 0.946]`), while `p50_all_latency_ratio` scored `0.837` with 95% CI `[0.745, 1.048]`.
2. **Held-out sample power**: Neither the 30 held-out repos (`[-11.35pp, +11.35pp]`) nor the 52 repository-only slice (`[-3.30pp, +12.98pp]`) establishes a 3pp noninferiority margin independently. With zero discordant pairs, this two-sided Tango interval requires at least `N = 125` tasks to clear `-3pp`.
3. **Sensitivity to one budget-capped stock run**: Both `rw`-only wins (`dbt-databricks-1428`, `rapid-mlx-289`) occurred in Dev Tier 2. On `rapid-mlx-289`, stock Codex stopped at the shared 1.5M-token broker limit (32 generations, 1.43M tokens). Excluding that pair leaves `61/75` vs `60/75` with Tango lower bound `-3.60pp` (outside `-3.0pp`), while token (`-58.9%`) and estimated USD (`-32.6%`) reductions persist.
4. **Infrastructure replacements**: Two Tier 1 Polyglot tasks (`dot-dsl`, `forth`) used replacement pairs after upstream SSE transport timeouts at 600s; excluding both gives `60/74` vs `58/74` (Tango lower bound `-2.37pp`).
5. **Single model, single rollout**: Results reflect `gpt-6.3-astra medium` with one solver rollout per arm per task. Dual grading checks verifier determinism on each patch, not run-to-run model variance or generalization to other model families.

## CLI modes

Run `rw run --help` for the options in your build. The default run uses OpenCode over ACP. A Responses broker requires `--responses-url` and `--model`. With a broker, `--hybrid` adds inspect, edit and verify tools. Hybrid runs keep edits by default, including on partial failure.

Use `--terminal-mode` only inside a trusted container. It enables hybrid mode, allows absolute paths and Git workflows, and defaults to 24 turns and 48 tool calls. The standalone `rw pack` command does not reproduce this evaluation’s initial context. The v13 identifier refers to the evaluated solver build.

## Local Verification & Harness Code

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

Full harness runners and scoring logic live in [bench/coding_pilot/pilot.py](../bench/coding_pilot/pilot.py), [bench/coding_pilot/scorer.py](../bench/coding_pilot/scorer.py), and [bench/README.md](../bench/README.md).
