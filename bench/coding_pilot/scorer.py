"""Pure-stdlib fail-closed Pareto and statistical scorer for the coding pilot.

Enforces:
- Zero-solve safety (0-vs-0 never wins; CPR/TPR undefined at 0 solves).
- Zero-denominator guards in every bootstrap resample.
- Model-specific official pricing map (fail-closed on unknown model without explicit rates)
  paired with flat 1x logical-token reference pricing.
- Language-stratified paired bootstrap resampling + paired noninferiority bound reporting.
- Minimum sample size promotion gate (`DESCRIPTIVE_ONLY` when N < promotion_min_n, default 24).
- Predeclared cost/latency ceilings on accuracy-superiority wins.
- Exact two-sided McNemar test + common-solve latency alongside all-task p50/p90.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import statistics
import sys
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SCALE = 1_000_000_000
TOKEN_BUCKETS = ("uncached", "cached", "cache_write", "output", "thinking")

# Verified official pricing schedules in nano-USD/token (SCALE = 1e9):
# - gpt-6.3-astra / gpt-6.2-astra: $8/M uncached, $0.40/M cached, $8/M cache_write, $40/M out (v5-v8 lock).
# - gpt-6.2-sol: $2/M uncached, $0.10/M cached, $2.50/M cache_write, $10/M out (OpenAI API schedule).
# - gemini-4-neon-high / xhigh: $1.25/M uncached, $0.125/M cached, $1.25/M cache_write, $10/M out (broker.py).
MODEL_OFFICIAL_RATES: dict[str, dict[str, int]] = {
    "gpt-6.3-astra": {
        "uncached": 8000,
        "cached": 400,
        "cache_write": 8000,
        "output": 40000,
        "thinking": 40000,
    },
    "gpt-6.2-astra": {
        "uncached": 8000,
        "cached": 400,
        "cache_write": 8000,
        "output": 40000,
        "thinking": 40000,
    },
    "gpt-6.2-sol": {
        "uncached": 2000,
        "cached": 100,
        "cache_write": 2500,
        "output": 10000,
        "thinking": 10000,
    },
    "gemini-4-neon-high": {
        "uncached": 1250,
        "cached": 125,
        "cache_write": 1250,
        "output": 10000,
        "thinking": 10000,
    },
    "gemini-4-neon-xhigh": {
        "uncached": 1250,
        "cached": 125,
        "cache_write": 1250,
        "output": 10000,
        "thinking": 10000,
    },
}

OFFICIAL_CACHED_RATES: dict[str, int] = dict(MODEL_OFFICIAL_RATES["gpt-6.3-astra"])


def _validate_rates(rates: Mapping[str, int | float]) -> dict[str, int | float]:
    out = dict(rates)
    if set(out.keys()) != set(TOKEN_BUCKETS):
        raise ValueError("rates must define exact TOKEN_BUCKETS keys")
    if any(type(v) not in (int, float) or not math.isfinite(v) or v < 0 for v in out.values()):
        raise ValueError("rates must be finite non-negative numbers")
    return out


def logical_rates_for(official_rates: Mapping[str, int | float]) -> dict[str, int | float]:
    """Flat no-cache-discount reference card: 1x input (cached == uncached), 4x output/thinking."""
    validated = _validate_rates(official_rates)
    unit = validated["uncached"] if validated["uncached"] > 0 else 1000
    return {
        "uncached": unit,
        "cached": unit,
        "cache_write": unit,
        "output": 4 * unit,
        "thinking": 4 * unit,
    }


LOGICAL_1X_RATES: dict[str, int | float] = logical_rates_for(OFFICIAL_CACHED_RATES)


def resolve_model_rates(
    model: str,
    explicit_rates: Mapping[str, int | float] | None = None,
) -> dict[str, int | float]:
    """Resolve official pricing for known models; fail closed on unknown model unless explicit rates given."""
    if explicit_rates is not None:
        return _validate_rates(explicit_rates)
    if model in MODEL_OFFICIAL_RATES:
        return dict(MODEL_OFFICIAL_RATES[model])
    known = ", ".join(sorted(MODEL_OFFICIAL_RATES))
    raise ValueError(f"unknown model {model!r} (known: {known}); supply explicit --rates")


def parse_rates_spec(raw: str) -> dict[str, int | float]:
    """Parse --rates as JSON mapping or 5 comma-separated nano-USD values."""
    text = raw.strip()
    if text.startswith("{"):
        parsed = json.loads(text)
        if not isinstance(parsed, Mapping):
            raise ValueError("--rates JSON must be an object")
        return _validate_rates(parsed)
    parts = [p.strip() for p in text.split(",") if p.strip()]
    if len(parts) != len(TOKEN_BUCKETS):
        raise ValueError("comma-separated --rates must specify 5 values: uncached,cached,cache_write,output,thinking")
    values: dict[str, int | float] = {}
    for bucket, tok in zip(TOKEN_BUCKETS, parts):
        num: int | float = int(tok) if tok.isdigit() else float(tok)
        values[bucket] = num
    return _validate_rates(values)


@dataclass(frozen=True)
class VerdictPolicy:
    alpha: float = 0.05
    noninferiority_margin: float = 0.03
    efficiency_cost_ceiling: float = 0.75
    efficiency_latency_ceiling: float = 0.90
    max_cost_multiplier_for_superiority: float = 1.50
    max_latency_multiplier_for_superiority: float = 1.50
    min_solved_rate_floor: float = 0.10
    min_common_solved_for_latency_check: int = 3
    promotion_min_n: int = 24
    n_boot: int = 10_000
    min_valid_boot_fraction: float = 0.95
    seed: int = 20261218


def price_usd(usage: Mapping[str, int], rates: Mapping[str, int | float]) -> float:
    return sum(usage[k] * rates[k] for k in TOKEN_BUCKETS) / SCALE


def percentile(values: Sequence[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(float(v) for v in values)
    if len(ordered) == 1:
        return ordered[0]
    pos = (pct / 100.0) * (len(ordered) - 1)
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return ordered[lo]
    frac = pos - lo
    return ordered[lo] * (1.0 - frac) + ordered[hi] * frac


def median_or_none(values: Sequence[float]) -> float | None:
    if not values:
        return None
    return float(statistics.median(values))


def exact_mcnemar_two_sided(n10: int, n01: int) -> float:
    """Exact two-sided McNemar binomial p-value for discordant pairs (n10, n01)."""
    if n10 < 0 or n01 < 0:
        raise ValueError("discordant counts must be non-negative")
    k = n10 + n01
    if k == 0:
        return 1.0
    m = min(n10, n01)
    tail = sum(math.comb(k, i) for i in range(0, m + 1)) / (2 ** k)
    return min(1.0, 2.0 * tail)


# Two-sided 95% standard normal quantile z_{0.975}.
Z_975 = 1.959963984540054


def tango_paired_score_ci95(n11: int, n10: int, n01: int, n00: int, *, z: float = Z_975) -> tuple[float, float]:
    """Non-degenerate analytical Tango (1998) 95% score CI for paired difference p_rw - p_stock.

    Pure stdlib math. Strictly non-degenerate when discordant counts n10 == n01 == 0
    (gives +/- z^2 / (N + z^2), e.g. [-0.1380, +0.1380] at N=24) and reduces identically
    to the McNemar score test at delta = 0.
    """
    if any(x < 0 for x in (n11, n10, n01, n00)):
        raise ValueError("2x2 contingency counts must be non-negative")
    n = n11 + n10 + n01 + n00
    if n <= 0:
        raise ValueError("total paired count N must be positive")
    b, c = n10, n01
    delta_hat = (b - c) / n

    def score(delta: float) -> float:
        # Constrained MLE q_tilde = p_01 solving 2N*q^2 + B*q + C = 0 on (max(0, -delta), (1-delta)/2).
        a_coef = 2.0 * n
        b_coef = (2.0 * n - b + c) * delta - (b + c)
        c_coef = -c * delta * (1.0 - delta)
        disc = max(0.0, b_coef * b_coef - 4.0 * a_coef * c_coef)
        q_tilde = (-b_coef + math.sqrt(disc)) / (2.0 * a_coef)
        var_term = 2.0 * q_tilde + delta * (1.0 - delta)
        if var_term <= 0.0:
            return 0.0
        return (b - c - n * delta) / math.sqrt(n * var_term)

    # Lower bound: solve score(delta) = +z on (-1, delta_hat) (score is strictly decreasing in delta).
    if delta_hat <= -1.0:
        lo = -1.0
    else:
        left, right = -1.0 + 1e-12, delta_hat
        if score(left) <= z:
            lo = -1.0
        else:
            for _ in range(64):
                mid = 0.5 * (left + right)
                if score(mid) > z:
                    left = mid
                else:
                    right = mid
            lo = 0.5 * (left + right)

    # Upper bound: solve score(delta) = -z on (delta_hat, 1).
    if delta_hat >= 1.0:
        hi = 1.0
    else:
        left, right = delta_hat, 1.0 - 1e-12
        if score(right) >= -z:
            hi = 1.0
        else:
            for _ in range(64):
                mid = 0.5 * (left + right)
                if score(mid) > -z:
                    left = mid
                else:
                    right = mid
            hi = 0.5 * (left + right)

    return (max(-1.0, lo), min(1.0, hi))


def _extract_usage(cell: Mapping[str, Any]) -> tuple[dict[str, int] | None, str | None]:
    usage = cell.get("usage")
    if not isinstance(usage, Mapping):
        return None, "missing_usage"
    parsed: dict[str, int] = {}
    for bucket in TOKEN_BUCKETS:
        val = usage.get(bucket)
        if type(val) is not int or val < 0:
            return None, f"invalid_usage_{bucket}"
        parsed[bucket] = val
    total = sum(parsed.values())
    declared_total = usage.get("total_tokens", total)
    if type(declared_total) is not int or declared_total != total:
        return None, "inconsistent_total_tokens"
    parsed["total_tokens"] = total
    return parsed, None


def _validate_cells(
    cells: Sequence[Mapping[str, Any]],
    *,
    candidate_arm: str,
    baseline_arm: str,
) -> tuple[list[str], dict[str, dict[str, Any]], dict[str, dict[str, Any]], list[str]]:
    issues: list[str] = []
    if not cells:
        return [], {}, {}, ["empty_cells"]

    cand_map: dict[str, dict[str, Any]] = {}
    base_map: dict[str, dict[str, Any]] = {}

    for idx, raw in enumerate(cells):
        if not isinstance(raw, Mapping):
            issues.append(f"row_{idx}:not_object")
            continue
        task_id = raw.get("task_id")
        arm = raw.get("arm")
        if not isinstance(task_id, str) or not task_id.strip():
            issues.append(f"row_{idx}:invalid_task_id")
            continue
        if arm not in (candidate_arm, baseline_arm):
            issues.append(f"{task_id}:unknown_arm:{arm}")
            continue
        target = cand_map if arm == candidate_arm else base_map
        if task_id in target:
            issues.append(f"{task_id}:{arm}:duplicate_cell")
            continue

        reward = raw.get("reward")
        if type(reward) is not int or reward not in (0, 1):
            issues.append(f"{task_id}:{arm}:invalid_reward")
            continue
        elapsed_ms = raw.get("elapsed_ms")
        if type(elapsed_ms) not in (int, float) or not math.isfinite(elapsed_ms) or elapsed_ms <= 0:
            issues.append(f"{task_id}:{arm}:invalid_elapsed_ms")
            continue
        status = raw.get("status", "")
        if status == "infra_error":
            issues.append(f"{task_id}:{arm}:infra_error_status")
            continue
        infra_errors = raw.get("infra_errors", [])
        if not isinstance(infra_errors, list) or len(infra_errors) > 0:
            issues.append(f"{task_id}:{arm}:infra_errors_present")
            continue
        if raw.get("usage_complete") is not True:
            issues.append(f"{task_id}:{arm}:usage_incomplete")
            continue
        if raw.get("replay_matched") is not True:
            issues.append(f"{task_id}:{arm}:replay_unverified")
            continue
        if raw.get("route_verified") is not True:
            issues.append(f"{task_id}:{arm}:route_unverified")
            continue
        generations = raw.get("generations", 0)
        if type(generations) is not int or generations < 1:
            issues.append(f"{task_id}:{arm}:zero_generations")
            continue
        usage, u_err = _extract_usage(raw)
        if u_err or usage is None:
            issues.append(f"{task_id}:{arm}:{u_err}")
            continue

        lang = raw.get("language", "unknown")
        if not isinstance(lang, str) or not lang.strip():
            lang = "unknown"

        target[task_id] = {
            "task_id": task_id,
            "arm": arm,
            "language": lang.lower(),
            "reward": reward,
            "elapsed_ms": float(elapsed_ms),
            "usage": usage,
            "generations": generations,
            "tool_calls": raw.get("tool_calls", 0),
        }

    if set(cand_map.keys()) != set(base_map.keys()):
        missing_in_cand = sorted(set(base_map) - set(cand_map))
        missing_in_base = sorted(set(cand_map) - set(base_map))
        if missing_in_cand:
            issues.append(f"unpaired_missing_{candidate_arm}:{','.join(missing_in_cand)}")
        if missing_in_base:
            issues.append(f"unpaired_missing_{baseline_arm}:{','.join(missing_in_base)}")

    task_ids = sorted(set(cand_map.keys()) & set(base_map.keys()))
    for tid in task_ids:
        if cand_map[tid]["language"] != base_map[tid]["language"]:
            issues.append(f"{tid}:language_mismatch")
    if not task_ids:
        issues.append("no_paired_tasks")
    return task_ids, cand_map, base_map, issues


def _arm_summary(
    rows: Sequence[Mapping[str, Any]],
    common_ids: set[str],
    official_rates: Mapping[str, int | float],
    logical_rates: Mapping[str, int | float],
) -> dict[str, Any]:
    n = len(rows)
    solves = sum(r["reward"] for r in rows)
    off_costs = [price_usd(r["usage"], official_rates) for r in rows]
    log_costs = [price_usd(r["usage"], logical_rates) for r in rows]
    tokens = [r["usage"]["total_tokens"] for r in rows]
    inputs = [r["usage"]["uncached"] + r["usage"]["cached"] + r["usage"]["cache_write"] for r in rows]
    cached = [r["usage"]["cached"] for r in rows]
    uncached_in = [r["usage"]["uncached"] + r["usage"]["cache_write"] for r in rows]
    all_ms = [r["elapsed_ms"] for r in rows]
    solved_ms = [r["elapsed_ms"] for r in rows if r["reward"] == 1]
    common_ms = [r["elapsed_ms"] for r in rows if r["task_id"] in common_ids]

    total_off = sum(off_costs)
    total_log = sum(log_costs)
    total_tok = sum(tokens)
    total_in = sum(inputs)
    total_cached = sum(cached)

    return {
        "n_tasks": n,
        "solves": solves,
        "solve_rate": solves / n if n else 0.0,
        "total_usd_official": total_off,
        "mean_usd_official": total_off / n if n else 0.0,
        # Strictly undefined (None) when solves == 0.
        "cpr_usd_official": (total_off / solves) if solves > 0 else None,
        "total_usd_logical": total_log,
        "mean_usd_logical": total_log / n if n else 0.0,
        "cpr_usd_logical": (total_log / solves) if solves > 0 else None,
        "total_tokens": total_tok,
        "mean_tokens": total_tok / n if n else 0.0,
        "tpr_tokens": (total_tok / solves) if solves > 0 else None,
        "total_uncached_input_tokens": sum(uncached_in),
        "cache_hit_ratio": (total_cached / total_in) if total_in > 0 else None,
        "p50_all_ms": percentile(all_ms, 50.0),
        "p90_all_ms": percentile(all_ms, 90.0),
        "p50_solved_ms": median_or_none(solved_ms),
        "p50_common_solved_ms": median_or_none(common_ms),
        "n_common_solved": len(common_ms),
    }


def _bootstrap_ci(
    samples: Sequence[float],
    total_draws: int,
    min_valid_fraction: float,
    point: float | None,
) -> dict[str, Any]:
    valid = len(samples)
    frac = valid / total_draws if total_draws > 0 else 0.0
    if point is None or valid == 0 or frac < min_valid_fraction:
        return {
            "point": point,
            "ci95": None,
            "valid_resamples": valid,
            "total_resamples": total_draws,
            "valid_fraction": frac,
            "undefined_reason": "zero_denominator_or_zero_solves",
        }
    lo = percentile(samples, 2.5)
    hi = percentile(samples, 97.5)
    return {
        "point": point,
        "ci95": [lo, hi],
        "valid_resamples": valid,
        "total_resamples": total_draws,
        "valid_fraction": frac,
        "undefined_reason": None,
    }


def _safe_ratio(num: float | None, den: float | None) -> float | None:
    if num is None or den is None or den <= 0:
        return None
    return num / den


def score_paired_run(
    cells: Sequence[Mapping[str, Any]],
    *,
    candidate_arm: str = "rw-loop",
    baseline_arm: str = "stock",
    model: str | None = None,
    official_rates: Mapping[str, int | float] | None = None,
    logical_rates: Mapping[str, int | float] | None = None,
    policy: VerdictPolicy = VerdictPolicy(),
) -> dict[str, Any]:
    if model is not None:
        off_rates = resolve_model_rates(model, official_rates)
    else:
        off_rates = _validate_rates(official_rates if official_rates is not None else OFFICIAL_CACHED_RATES)
    log_rates = _validate_rates(logical_rates) if logical_rates is not None else logical_rates_for(off_rates)

    task_ids, cand_map, base_map, issues = _validate_cells(
        cells, candidate_arm=candidate_arm, baseline_arm=baseline_arm
    )
    if issues:
        return {
            "valid": False,
            "verdict": "INVALID",
            "issues": issues,
            "candidate_arm": candidate_arm,
            "baseline_arm": baseline_arm,
            "n_tasks": len(task_ids),
        }

    n = len(task_ids)
    cand_rows = [cand_map[tid] for tid in task_ids]
    base_rows = [base_map[tid] for tid in task_ids]
    common_ids = {tid for tid in task_ids if cand_map[tid]["reward"] == 1 and base_map[tid]["reward"] == 1}

    cand_sum = _arm_summary(cand_rows, common_ids, off_rates, log_rates)
    base_sum = _arm_summary(base_rows, common_ids, off_rates, log_rates)

    n11 = sum(1 for tid in task_ids if cand_map[tid]["reward"] == 1 and base_map[tid]["reward"] == 1)
    n10 = sum(1 for tid in task_ids if cand_map[tid]["reward"] == 1 and base_map[tid]["reward"] == 0)
    n01 = sum(1 for tid in task_ids if cand_map[tid]["reward"] == 0 and base_map[tid]["reward"] == 1)
    n00 = sum(1 for tid in task_ids if cand_map[tid]["reward"] == 0 and base_map[tid]["reward"] == 0)
    mcnemar_p = exact_mcnemar_two_sided(n10, n01)

    delta_r = cand_sum["solve_rate"] - base_sum["solve_rate"]
    pt_cost_off = _safe_ratio(cand_sum["mean_usd_official"], base_sum["mean_usd_official"])
    pt_cost_log = _safe_ratio(cand_sum["mean_usd_logical"], base_sum["mean_usd_logical"])
    pt_cpr_off = _safe_ratio(cand_sum["cpr_usd_official"], base_sum["cpr_usd_official"])
    pt_cpr_log = _safe_ratio(cand_sum["cpr_usd_logical"], base_sum["cpr_usd_logical"])
    pt_tok = _safe_ratio(cand_sum["mean_tokens"], base_sum["mean_tokens"])
    pt_tpr = _safe_ratio(cand_sum["tpr_tokens"], base_sum["tpr_tokens"])
    pt_p50_all = _safe_ratio(cand_sum["p50_all_ms"], base_sum["p50_all_ms"])
    pt_p50_common = _safe_ratio(cand_sum["p50_common_solved_ms"], base_sum["p50_common_solved_ms"])

    # Language-stratified index groups preserve language balance in every bootstrap resample.
    strata_indices: dict[str, list[int]] = {}
    for idx, row in enumerate(cand_rows):
        strata_indices.setdefault(row["language"], []).append(idx)
    ordered_strata = [strata_indices[lang] for lang in sorted(strata_indices)]
    language_strata = {lang: len(idxs) for lang, idxs in sorted(strata_indices.items())}

    y_c = [r["reward"] for r in cand_rows]
    y_b = [r["reward"] for r in base_rows]
    off_c = [price_usd(r["usage"], off_rates) for r in cand_rows]
    off_b = [price_usd(r["usage"], off_rates) for r in base_rows]
    log_c = [price_usd(r["usage"], log_rates) for r in cand_rows]
    log_b = [price_usd(r["usage"], log_rates) for r in base_rows]
    tok_c = [float(r["usage"]["total_tokens"]) for r in cand_rows]
    tok_b = [float(r["usage"]["total_tokens"]) for r in base_rows]
    ms_c = [r["elapsed_ms"] for r in cand_rows]
    ms_b = [r["elapsed_ms"] for r in base_rows]

    rng = random.Random(policy.seed)
    n_boot = policy.n_boot
    b_delta_r: list[float] = []
    b_cost_off: list[float] = []
    b_cost_log: list[float] = []
    b_cpr_off: list[float] = []
    b_cpr_log: list[float] = []
    b_tok: list[float] = []
    b_tpr: list[float] = []
    b_p50_all: list[float] = []
    b_p50_common: list[float] = []

    for _ in range(n_boot):
        idxs: list[int] = []
        for grp in ordered_strata:
            g_len = len(grp)
            idxs.extend(grp[rng.randrange(g_len)] for _ in range(g_len))

        sc = sum(y_c[i] for i in idxs)
        sb = sum(y_b[i] for i in idxs)
        b_delta_r.append((sc - sb) / n)

        sum_off_c = sum(off_c[i] for i in idxs)
        sum_off_b = sum(off_b[i] for i in idxs)
        if sum_off_b > 0:
            b_cost_off.append(sum_off_c / sum_off_b)

        sum_log_c = sum(log_c[i] for i in idxs)
        sum_log_b = sum(log_b[i] for i in idxs)
        if sum_log_b > 0:
            b_cost_log.append(sum_log_c / sum_log_b)

        if sc > 0 and sb > 0:
            if sum_off_b > 0:
                b_cpr_off.append((sum_off_c / sc) / (sum_off_b / sb))
            if sum_log_b > 0:
                b_cpr_log.append((sum_log_c / sc) / (sum_log_b / sb))

        sum_tok_c = sum(tok_c[i] for i in idxs)
        sum_tok_b = sum(tok_b[i] for i in idxs)
        if sum_tok_b > 0:
            b_tok.append(sum_tok_c / sum_tok_b)
            if sc > 0 and sb > 0:
                b_tpr.append((sum_tok_c / sc) / (sum_tok_b / sb))

        med_c = statistics.median(ms_c[i] for i in idxs)
        med_b = statistics.median(ms_b[i] for i in idxs)
        if med_b > 0:
            b_p50_all.append(med_c / med_b)

        common_idxs = [i for i in idxs if y_c[i] == 1 and y_b[i] == 1]
        if common_idxs:
            cmed_c = statistics.median(ms_c[i] for i in common_idxs)
            cmed_b = statistics.median(ms_b[i] for i in common_idxs)
            if cmed_b > 0:
                b_p50_common.append(cmed_c / cmed_b)

    mvf = policy.min_valid_boot_fraction
    paired = {
        "delta_solve_rate": _bootstrap_ci(b_delta_r, n_boot, mvf, delta_r),
        "cost_ratio_official": _bootstrap_ci(b_cost_off, n_boot, mvf, pt_cost_off),
        "cost_ratio_logical": _bootstrap_ci(b_cost_log, n_boot, mvf, pt_cost_log),
        "cpr_ratio_official": _bootstrap_ci(b_cpr_off, n_boot, mvf, pt_cpr_off),
        "cpr_ratio_logical": _bootstrap_ci(b_cpr_log, n_boot, mvf, pt_cpr_log),
        "token_ratio": _bootstrap_ci(b_tok, n_boot, mvf, pt_tok),
        "tpr_ratio": _bootstrap_ci(b_tpr, n_boot, mvf, pt_tpr),
        "p50_all_latency_ratio": _bootstrap_ci(b_p50_all, n_boot, mvf, pt_p50_all),
        "p50_common_solved_latency_ratio": _bootstrap_ci(b_p50_common, n_boot, mvf, pt_p50_common),
    }

    dr_boot_ci = paired["delta_solve_rate"]["ci95"]
    tango_lo, tango_hi = tango_paired_score_ci95(n11, n10, n01, n00)
    noninferiority = {
        "method": "tango_paired_score_95",
        "margin": policy.noninferiority_margin,
        "lower_bound": tango_lo,
        "upper_bound": tango_hi,
        "analytical_ci95": [tango_lo, tango_hi],
        "bootstrap_ci95_descriptive": dr_boot_ci,
        "passed": bool(delta_r >= 0 and tango_lo >= -policy.noninferiority_margin),
    }

    pricing_flipped = (
        pt_cost_off is not None
        and pt_cost_log is not None
        and ((pt_cost_off < 1.0) != (pt_cost_log < 1.0))
    )

    min_solves = max(1, math.ceil(policy.min_solved_rate_floor * n))
    verdict, verdict_reasons = _decide_verdict(
        n_tasks=n,
        cand_sum=cand_sum,
        base_sum=base_sum,
        delta_r=delta_r,
        mcnemar_p=mcnemar_p,
        paired=paired,
        noninferiority=noninferiority,
        min_solves=min_solves,
        n_common_solved=n11,
        policy=policy,
    )

    return {
        "valid": True,
        "verdict": verdict,
        "verdict_reasons": verdict_reasons,
        "candidate_arm": candidate_arm,
        "baseline_arm": baseline_arm,
        "model": model,
        "n_tasks": n,
        "promotion_min_n": policy.promotion_min_n,
        "min_solved_coverage": min_solves,
        "descriptive_small_n": n < policy.promotion_min_n,
        "bootstrap_method": "language_stratified_paired",
        "language_strata": language_strata,
        "pricing_verdict_flipped": pricing_flipped,
        "contingency": {"n11": n11, "n10": n10, "n01": n01, "n00": n00},
        "mcnemar_exact_p": mcnemar_p,
        "noninferiority": noninferiority,
        "arms": {candidate_arm: cand_sum, baseline_arm: base_sum},
        "paired": paired,
        "policy": {
            "alpha": policy.alpha,
            "noninferiority_margin": policy.noninferiority_margin,
            "efficiency_cost_ceiling": policy.efficiency_cost_ceiling,
            "efficiency_latency_ceiling": policy.efficiency_latency_ceiling,
            "max_cost_multiplier_for_superiority": policy.max_cost_multiplier_for_superiority,
            "max_latency_multiplier_for_superiority": policy.max_latency_multiplier_for_superiority,
            "min_solved_rate_floor": policy.min_solved_rate_floor,
            "min_common_solved_for_latency_check": policy.min_common_solved_for_latency_check,
            "promotion_min_n": policy.promotion_min_n,
            "n_boot": policy.n_boot,
            "min_valid_boot_fraction": policy.min_valid_boot_fraction,
        },
        "rates": {"official_cached": off_rates, "logical_1x": log_rates},
    }


def _decide_verdict(
    *,
    n_tasks: int,
    cand_sum: Mapping[str, Any],
    base_sum: Mapping[str, Any],
    delta_r: float,
    mcnemar_p: float,
    paired: Mapping[str, Mapping[str, Any]],
    noninferiority: Mapping[str, Any],
    min_solves: int,
    n_common_solved: int,
    policy: VerdictPolicy,
) -> tuple[str, list[str]]:
    sc = cand_sum["solves"]
    sb = base_sum["solves"]

    # Rule 1: 0-vs-0 NEVER wins (guards against fast-fail efficiency gaming).
    if sc == 0 and sb == 0:
        return "NO_SIGNAL", ["zero_solves_both_arms"]

    # Rule 2: Hard minimum-N promotion gate. Small samples are descriptive only.
    if n_tasks < policy.promotion_min_n:
        return "DESCRIPTIVE_ONLY", [f"below_promotion_min_n:{n_tasks}<{policy.promotion_min_n}"]

    # Rule 3: Statistically significant accuracy regression -> LOSS (exact McNemar or analytical CI < 0).
    tango_hi = noninferiority["upper_bound"]
    if (delta_r < 0 and mcnemar_p < policy.alpha) or (tango_hi is not None and tango_hi < 0):
        return "LOSS", ["accuracy_regression"]

    # Rule 4: Formal exact McNemar superiority with predeclared budget ceilings.
    if delta_r > 0 and mcnemar_p < policy.alpha and sc >= min_solves:
        off_r = paired["cost_ratio_official"]["point"]
        log_r = paired["cost_ratio_logical"]["point"]
        lat_r = paired["p50_all_latency_ratio"]["point"]
        com_r = paired["p50_common_solved_latency_ratio"]["point"]

        over_budget: list[str] = []
        if off_r is None or off_r > policy.max_cost_multiplier_for_superiority:
            over_budget.append("official_cost_over_ceiling")
        if log_r is None or log_r > policy.max_cost_multiplier_for_superiority:
            over_budget.append("logical_cost_over_ceiling")
        if lat_r is None or lat_r > policy.max_latency_multiplier_for_superiority:
            over_budget.append("p50_all_latency_over_ceiling")
        if (
            n_common_solved >= policy.min_common_solved_for_latency_check
            and (com_r is None or com_r > policy.max_latency_multiplier_for_superiority)
        ):
            over_budget.append("p50_common_latency_over_ceiling")

        if over_budget:
            return "ACCURACY_GAIN_OVER_BUDGET", over_budget
        return "WIN_SUPERIORITY", ["mcnemar_superiority_within_budget"]

    # Rule 5: Paired noninferiority efficiency win (requires solved coverage in BOTH arms).
    if sc >= min_solves and sb >= min_solves:
        off_ci = paired["cost_ratio_official"]["ci95"]
        log_ci = paired["cost_ratio_logical"]["ci95"]
        lat_ci = paired["p50_all_latency_ratio"]["ci95"]
        com_pt = paired["p50_common_solved_latency_ratio"]["point"]

        cheaper_both = (
            off_ci is not None
            and off_ci[1] <= policy.efficiency_cost_ceiling
            and log_ci is not None
            and log_ci[1] <= policy.efficiency_cost_ceiling
        )
        faster_all = lat_ci is not None and lat_ci[1] <= policy.efficiency_latency_ceiling
        common_ok = (
            n_common_solved < policy.min_common_solved_for_latency_check
            or (com_pt is not None and com_pt <= 1.0)
        )
        if noninferiority["passed"] and cheaper_both and faster_all and common_ok:
            return "WIN_EFFICIENCY", ["paired_noninferior_dual_cost_and_latency_win"]

    # Rule 6: Insufficient solved coverage in both arms -> NO_SIGNAL.
    if max(sc, sb) < min_solves:
        return "NO_SIGNAL", ["below_min_solved_coverage"]

    return "TIE_INCONCLUSIVE", ["no_statistically_established_dominance"]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cells_json", type=Path, help="Path to cells.json array")
    parser.add_argument("--candidate", default="rw-loop")
    parser.add_argument("--baseline", default="stock")
    parser.add_argument("--model", default="gpt-6.3-astra")
    parser.add_argument("--rates", help="Explicit official rates (JSON object or 5 comma-separated nano-USD ints)")
    parser.add_argument("--promotion-min-n", type=int, default=24)
    parser.add_argument("--n-boot", type=int, default=10_000)
    args = parser.parse_args(argv)
    explicit = parse_rates_spec(args.rates) if args.rates else None
    cells = json.loads(args.cells_json.read_text(encoding="utf-8"))
    report = score_paired_run(
        cells,
        candidate_arm=args.candidate,
        baseline_arm=args.baseline,
        model=args.model,
        official_rates=explicit,
        policy=VerdictPolicy(promotion_min_n=args.promotion_min_n, n_boot=args.n_boot),
    )
    print(json.dumps(report, indent=2, sort_keys=True, allow_nan=False))
    return 0 if report["valid"] else 1


if __name__ == "__main__":
    sys.exit(main())
