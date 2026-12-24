"""Offline unit tests for Phase 1 Docker-backed coding pilot.

No Docker daemon, no network calls, and no live LLM endpoints required.
Covers all P0/P1 invariants and regression checks:
- P0 #1: Dockerfile does NOT bake /opt/solver, /opt/rw-transport, or /run/broker.
- P0 #2: docker cp passes literal "{src}/." string (never Path / ".").
- P0 #3: Fail-closed protected test/config patch rejection before git apply,
         pristine base-tree digest check, and positive test execution parsing.
- P0 #4: Fail-closed empty broker log and strict measure_cell checks.
- P1 #5: codex-code-mode-host required unconditionally and hashed in manifest.
- P1 #6: Phase 1 AiderPolyglotAdapter explicitly gates unsupported JS/TS/Java.
- P1 #7: N < promotion_min_n (default 24) returns DESCRIPTIVE_ONLY;
         language-stratified paired bootstrap + noninferiority reporting.
- P1 #8: Model-specific pricing map, fail-closed unknown model, full freeze manifest.
- Broker parity: reused bench/swe_race/broker.py invariants intact.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import socket
import subprocess
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

if __package__:
    from . import pilot, scorer
else:
    import pilot
    import scorer

broker = pilot.broker
IMG_SHA = "sha256:" + "a" * 64
CID_A = "1" * 64
CID_B = "2" * 64


def make_usage(
    *,
    uncached: int = 1000,
    cached: int = 0,
    cache_write: int = 0,
    output: int = 200,
    thinking: int = 0,
) -> dict[str, int]:
    total = uncached + cached + cache_write + output + thinking
    return {
        "uncached": uncached,
        "cached": cached,
        "cache_write": cache_write,
        "output": output,
        "thinking": thinking,
        "total_tokens": total,
    }


def make_cell(
    task_id: str,
    arm: str,
    reward: int,
    *,
    language: str = "python",
    elapsed_ms: int = 10_000,
    usage: dict[str, int] | None = None,
    usage_complete: bool = True,
    infra_errors: list[str] | None = None,
    replay_matched: bool = True,
    route_verified: bool = True,
    generations: int = 2,
    status: str | None = None,
) -> dict[str, object]:
    return {
        "task_id": task_id,
        "language": language,
        "arm": arm,
        "reward": reward,
        "status": status or ("resolved" if reward == 1 else "task_failed"),
        "elapsed_ms": elapsed_ms,
        "usage": usage or make_usage(),
        "usage_complete": usage_complete,
        "infra_errors": list(infra_errors) if infra_errors is not None else [],
        "replay_matched": replay_matched,
        "route_verified": route_verified,
        "generations": generations,
        "tool_calls": 3,
    }


class TestScorerP0P1(unittest.TestCase):
    def test_zero_vs_zero_never_wins_and_cpr_tpr_undefined(self):
        cells = []
        for i in range(24):
            tid = f"t-{i:02d}"
            lang = "python" if i < 12 else "typescript"
            cells.append(make_cell(tid, "rw-loop", 0, language=lang, elapsed_ms=1_000, usage=make_usage(uncached=500, output=50)))
            cells.append(make_cell(tid, "stock", 0, language=lang, elapsed_ms=10_000, usage=make_usage(uncached=5000, output=500)))
        report = scorer.score_paired_run(cells, policy=scorer.VerdictPolicy(n_boot=500))
        self.assertTrue(report["valid"])
        self.assertEqual(report["verdict"], "NO_SIGNAL")
        self.assertIn("zero_solves_both_arms", report["verdict_reasons"])
        for arm in ("rw-loop", "stock"):
            self.assertIsNone(report["arms"][arm]["cpr_usd_official"])
            self.assertIsNone(report["arms"][arm]["cpr_usd_logical"])
            self.assertIsNone(report["arms"][arm]["tpr_tokens"])
            self.assertIsNone(report["arms"][arm]["p50_solved_ms"])
            self.assertIsNone(report["arms"][arm]["p50_common_solved_ms"])
        self.assertIsNone(report["paired"]["cpr_ratio_official"]["ci95"])
        self.assertIsNone(report["paired"]["tpr_ratio"]["ci95"])

    def test_small_n_returns_descriptive_only_never_win(self):
        # P1 #7: N=1 (1-vs-1, 50% cheaper & faster) MUST return DESCRIPTIVE_ONLY under default policy.
        n1 = [
            make_cell("t-0", "rw-loop", 1, elapsed_ms=4_000, usage=make_usage(uncached=1000, output=100)),
            make_cell("t-0", "stock", 1, elapsed_ms=10_000, usage=make_usage(uncached=4000, output=400)),
        ]
        rep1 = scorer.score_paired_run(n1, policy=scorer.VerdictPolicy(n_boot=300))
        self.assertTrue(rep1["valid"])
        self.assertEqual(rep1["verdict"], "DESCRIPTIVE_ONLY")
        self.assertTrue(rep1["descriptive_small_n"])
        self.assertIn("below_promotion_min_n:1<24", rep1["verdict_reasons"])

        # N=12 also returns DESCRIPTIVE_ONLY under default promotion_min_n=24.
        n12 = []
        for i in range(12):
            tid = f"t-{i:02d}"
            n12.append(make_cell(tid, "rw-loop", 1, elapsed_ms=4_000, usage=make_usage(uncached=1000, output=100)))
            n12.append(make_cell(tid, "stock", 1, elapsed_ms=10_000, usage=make_usage(uncached=4000, output=400)))
        rep12 = scorer.score_paired_run(n12, policy=scorer.VerdictPolicy(n_boot=300))
        self.assertEqual(rep12["verdict"], "DESCRIPTIVE_ONLY")

    def test_tango_analytical_noninferiority_non_degenerate_at_zero_discordance(self):
        # At N=24 with 0 wins and 0 losses, percentile bootstrap degenerates to [0.0, 0.0],
        # whereas analytical Tango (1998) 95% score CI is ~[-0.1380, +0.1380].
        lo, hi = scorer.tango_paired_score_ci95(24, 0, 0, 0)
        self.assertLess(lo, -0.13)
        self.assertGreater(lo, -0.15)
        self.assertAlmostEqual(hi, -lo, places=10)

        cells = []
        for i in range(24):
            tid = f"t-{i:02d}"
            lang = "python" if i < 12 else "typescript"
            cells.append(make_cell(tid, "rw-loop", 1, language=lang, elapsed_ms=5_000, usage=make_usage(uncached=2000, output=200)))
            cells.append(make_cell(tid, "stock", 1, language=lang, elapsed_ms=10_000, usage=make_usage(uncached=4000, output=400)))
        rep24 = scorer.score_paired_run(cells, model="gpt-6.3-astra", policy=scorer.VerdictPolicy(n_boot=500))
        self.assertEqual(rep24["bootstrap_method"], "language_stratified_paired")
        self.assertEqual(rep24["language_strata"], {"python": 12, "typescript": 12})
        self.assertEqual(rep24["noninferiority"]["method"], "tango_paired_score_95")
        self.assertEqual(rep24["noninferiority"]["bootstrap_ci95_descriptive"], [0.0, 0.0])
        self.assertLess(rep24["noninferiority"]["lower_bound"], -0.13)
        # Under strict margin=0.03, N=24 with 0/0 discordance CANNOT prove noninferiority -> TIE_INCONCLUSIVE.
        self.assertFalse(rep24["noninferiority"]["passed"])
        self.assertEqual(rep24["verdict"], "TIE_INCONCLUSIVE")

        # When N=130 with 0/0 discordance (Tango lower bound = -0.0287 >= -0.03), WIN_EFFICIENCY holds.
        cells130 = []
        for i in range(130):
            tid = f"big-{i:03d}"
            lang = "python" if i < 65 else "typescript"
            cells130.append(make_cell(tid, "rw-loop", 1, language=lang, elapsed_ms=5_000, usage=make_usage(uncached=2000, output=200)))
            cells130.append(make_cell(tid, "stock", 1, language=lang, elapsed_ms=10_000, usage=make_usage(uncached=4000, output=400)))
        win = scorer.score_paired_run(cells130, model="gpt-6.3-astra", policy=scorer.VerdictPolicy(n_boot=400))
        self.assertEqual(win["verdict"], "WIN_EFFICIENCY")
        self.assertTrue(win["noninferiority"]["passed"])
        self.assertGreaterEqual(win["noninferiority"]["lower_bound"], -0.03)
        self.assertLess(win["noninferiority"]["lower_bound"], 0.0)
        self.assertEqual(win["arms"]["rw-loop"]["p50_common_solved_ms"], 5000.0)
        self.assertEqual(win["arms"]["stock"]["p50_common_solved_ms"], 10000.0)

    def test_zero_denominator_bootstrap_guard_does_not_crash(self):
        cells = []
        for i in range(24):
            tid = f"t-{i:02d}"
            cells.append(make_cell(tid, "rw-loop", 1 if i < 2 else 0, elapsed_ms=5_000))
            cells.append(make_cell(tid, "stock", 1 if i == 0 else 0, elapsed_ms=10_000))
        report = scorer.score_paired_run(cells, policy=scorer.VerdictPolicy(n_boot=1000, seed=7))
        self.assertTrue(report["valid"])
        cpr = report["paired"]["cpr_ratio_official"]
        self.assertIsNotNone(cpr["point"])
        self.assertLess(cpr["valid_fraction"], 0.95)
        self.assertIsNone(cpr["ci95"])

        zero_tok = [
            make_cell("z-0", "rw-loop", 1, elapsed_ms=1000, usage=make_usage(uncached=100, output=10)),
            make_cell("z-0", "stock", 1, elapsed_ms=1000, usage=make_usage(uncached=0, output=0)),
        ]
        z_rep = scorer.score_paired_run(zero_tok, policy=scorer.VerdictPolicy(n_boot=200))
        self.assertTrue(z_rep["valid"])
        self.assertIsNone(z_rep["paired"]["cost_ratio_official"]["point"])
        self.assertIsNone(z_rep["paired"]["cost_ratio_official"]["ci95"])

    def test_exact_mcnemar_two_sided_values(self):
        self.assertEqual(scorer.exact_mcnemar_two_sided(0, 0), 1.0)
        self.assertAlmostEqual(scorer.exact_mcnemar_two_sided(5, 0), 2 / 32, places=12)
        self.assertAlmostEqual(scorer.exact_mcnemar_two_sided(6, 0), 2 / 64, places=12)
        self.assertAlmostEqual(scorer.exact_mcnemar_two_sided(8, 0), 2 / 256, places=12)
        self.assertAlmostEqual(scorer.exact_mcnemar_two_sided(7, 1), 2 * (1 + 8) / 256, places=12)
        self.assertEqual(scorer.exact_mcnemar_two_sided(4, 4), 1.0)

    def test_dual_pricing_flip_blocks_efficiency_win(self):
        cells = []
        for i in range(24):
            tid = f"t-{i:02d}"
            cells.append(make_cell(tid, "rw-loop", 1, elapsed_ms=4_000, usage=make_usage(uncached=5000, cached=0, output=200)))
            cells.append(make_cell(tid, "stock", 1, elapsed_ms=10_000, usage=make_usage(uncached=1000, cached=20000, output=200)))
        report = scorer.score_paired_run(cells, model="gpt-6.3-astra", policy=scorer.VerdictPolicy(n_boot=500))
        self.assertTrue(report["valid"])
        self.assertTrue(report["pricing_verdict_flipped"])
        self.assertGreater(report["paired"]["cost_ratio_official"]["point"], 1.0)
        self.assertLess(report["paired"]["cost_ratio_logical"]["point"], 0.5)
        self.assertEqual(report["verdict"], "TIE_INCONCLUSIVE")

    def test_common_solve_latency_blocks_fast_fail_gaming(self):
        gamed = []
        for i in range(24):
            tid = f"g-{i:02d}"
            solved = 1 if i < 6 else 0
            rw_ms = 12_000 if solved else 1_000
            gamed.append(make_cell(tid, "rw-loop", solved, elapsed_ms=rw_ms, usage=make_usage(uncached=1000, output=100)))
            gamed.append(make_cell(tid, "stock", solved, elapsed_ms=10_000, usage=make_usage(uncached=4000, output=400)))
        g_rep = scorer.score_paired_run(gamed, policy=scorer.VerdictPolicy(n_boot=500))
        self.assertLess(g_rep["paired"]["p50_all_latency_ratio"]["point"], 0.2)
        self.assertGreater(g_rep["paired"]["p50_common_solved_latency_ratio"]["point"], 1.0)
        self.assertNotEqual(g_rep["verdict"], "WIN_EFFICIENCY")

    def test_budget_capped_accuracy_superiority(self):
        def build_cells(rw_uncached: int, rw_ms: int):
            out = []
            for i in range(24):
                tid = f"s-{i:02d}"
                rw_y = 1 if i < 16 else 0
                st_y = 1 if i < 8 else 0
                out.append(make_cell(tid, "rw-loop", rw_y, elapsed_ms=rw_ms, usage=make_usage(uncached=rw_uncached, output=200)))
                out.append(make_cell(tid, "stock", st_y, elapsed_ms=10_000, usage=make_usage(uncached=2000, output=200)))
            return out

        within = scorer.score_paired_run(build_cells(2200, 11_000), policy=scorer.VerdictPolicy(n_boot=500))
        self.assertEqual(within["verdict"], "WIN_SUPERIORITY")
        self.assertLess(within["mcnemar_exact_p"], 0.05)

        over_cost = scorer.score_paired_run(build_cells(6000, 11_000), policy=scorer.VerdictPolicy(n_boot=500))
        self.assertEqual(over_cost["verdict"], "ACCURACY_GAIN_OVER_BUDGET")
        self.assertIn("official_cost_over_ceiling", over_cost["verdict_reasons"])

        over_lat = scorer.score_paired_run(build_cells(2000, 20_000), policy=scorer.VerdictPolicy(n_boot=500))
        self.assertEqual(over_lat["verdict"], "ACCURACY_GAIN_OVER_BUDGET")
        self.assertIn("p50_all_latency_over_ceiling", over_lat["verdict_reasons"])

    def test_model_specific_pricing_and_unknown_model_fail_closed(self):
        for model_name in ("gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gemini-4-neon-high", "gemini-4-neon-xhigh"):
            rates = scorer.resolve_model_rates(model_name)
            self.assertEqual(set(rates.keys()), set(scorer.TOKEN_BUCKETS))
        self.assertEqual(scorer.resolve_model_rates("gpt-6.2-sol")["uncached"], 2000)
        self.assertEqual(scorer.resolve_model_rates("gemini-4-neon-xhigh")["uncached"], 1250)

        with self.assertRaises(ValueError):
            scorer.resolve_model_rates("unknown-model-99")

        explicit = scorer.parse_rates_spec("3000,300,3000,15000,15000")
        self.assertEqual(scorer.resolve_model_rates("unknown-model-99", explicit)["output"], 15000)
        explicit_json = scorer.parse_rates_spec('{"uncached":100,"cached":10,"cache_write":100,"output":500,"thinking":500}')
        self.assertEqual(explicit_json["cached"], 10)

    def test_fail_closed_invalid_gates_including_zero_generations(self):
        base = [make_cell("t-1", "rw-loop", 1), make_cell("t-1", "stock", 1)]
        for field, bad_val in (
            ("usage_complete", False),
            ("replay_matched", False),
            ("route_verified", False),
            ("infra_errors", ["broker_fault"]),
            ("status", "infra_error"),
            ("generations", 0),
        ):
            mutated = [dict(base[0], **{field: bad_val}), base[1]]
            rep = scorer.score_paired_run(mutated, policy=scorer.VerdictPolicy(n_boot=100))
            self.assertFalse(rep["valid"], f"expected invalid when {field}={bad_val}")
            self.assertEqual(rep["verdict"], "INVALID")


class _FakeHTTPResponse:
    def __init__(self, payload: bytes, status: int = 200):
        self.status = status
        self._buf = io.BytesIO(payload)
        self.length = len(payload)
        self.headers = self

    def get_content_type(self) -> str:
        return "application/json"

    def getheader(self, name: str, default=None):
        return {"X-Request-Id": "req-parity-1", "Content-Type": "application/json"}.get(name, default)

    def read1(self, n: int = -1) -> bytes:
        chunk = self._buf.read(n)
        self.length -= len(chunk)
        return chunk

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class _FakeHTTPConn:
    def __init__(self, payload: bytes):
        self._payload = payload
        self.sock = None

    def request(self, method: str, path: str, body: bytes, headers: dict):
        self.last_body = body

    def getresponse(self):
        return _FakeHTTPResponse(self._payload)

    def close(self):
        pass


def _post_unix(sock_path: Path, body: bytes) -> tuple[int, bytes]:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.connect(str(sock_path))
        req = (
            f"POST /v1/responses HTTP/1.1\r\n"
            f"Host: localhost\r\n"
            f"Content-Length: {len(body)}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii") + body
        s.sendall(req)
        chunks = []
        while data := s.recv(65536):
            chunks.append(data)
    raw = b"".join(chunks)
    head, _, payload = raw.partition(b"\r\n\r\n")
    status = int(head.split(b" ", 2)[1])
    return status, payload


class TestBrokerParity(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cp-broker-test-"))
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", str(self.tmp)], check=False))
        self.route = broker.Route("cliproxyapi", pilot.ENDPOINT_ID, {"Authorization": "Bearer secret-key"})

    def test_pilot_reuses_swe_race_broker_directly(self):
        broker_path = Path(pilot.broker.__file__).resolve()
        self.assertEqual(broker_path, (Path(__file__).resolve().parent.parent / "swe_race" / "broker.py").resolve())
        self.assertTrue(pilot.PROFILE.strict_token_ceiling)
        self.assertTrue(pilot.PROFILE.reject_duplicate_generated)

    def test_symmetric_data_image_validation_both_arms(self):
        valid_img = {"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo="}
        bad_url_img = {"type": "input_image", "image_url": "https://attacker.example/leak.png"}

        for arm in ("rw-loop", "stock"):
            gate = broker.Broker(
                self.tmp / f"{arm}.sock", arm, self.tmp / f"{arm}.jsonl",
                task_id="parity", route=self.route, version="gpt-6.3-astra@created=1", profile=pilot.PROFILE,
            )
            base = {"model": pilot.MODEL, "reasoning": {"effort": pilot.EFFORT}, "tools": []}
            self.assertIsNone(gate.check(dict(base, input=[{"type": "function_call_output", "call_id": "c1", "output": [valid_img]}])))
            self.assertEqual(gate.check(dict(base, input=[{"type": "function_call_output", "call_id": "c1", "output": [bad_url_img]}])), "tools")
            self.assertEqual(gate.check(dict(base, input=[{"type": "message", "role": "user", "content": [valid_img]}])), "tools")

    def test_strict_token_ceiling_and_reject_duplicate_generated(self):
        tight_profile = broker.Profile(
            model=pilot.MODEL, provider=pilot.PROVIDER, effort=pilot.EFFORT, stock_client="codex",
            max_calls=10, max_tool_calls=20, token_limit=20_000,
            rates=scorer.resolve_model_rates(pilot.MODEL),
            strict_token_ceiling=True, reject_duplicate_generated=True,
        )
        upstream_resp = json.dumps({
            "id": "resp-1", "model": pilot.MODEL, "status": "completed",
            "reasoning": {"effort": pilot.EFFORT},
            "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]}],
            "usage": {
                "input_tokens": 5000, "output_tokens": 1000, "total_tokens": 6000,
                "input_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 0},
                "output_tokens_details": {"reasoning_tokens": 0},
            },
        }).encode("utf-8")

        sock = self.tmp / "live.sock"
        log = self.tmp / "requests.jsonl"
        with patch.object(broker.Route, "connect", side_effect=lambda *a, **k: (_FakeHTTPConn(upstream_resp), "/v1")):
            with broker.Broker(
                sock, "rw-loop", log, task_id="t1", route=self.route,
                version="gpt-6.3-astra@created=1", profile=tight_profile,
            ) as gate:
                body1 = json.dumps({"model": pilot.MODEL, "reasoning": {"effort": pilot.EFFORT}, "tools": [], "input": "first"}).encode("utf-8")
                self.assertEqual(_post_unix(sock, body1)[0], 200)
                body2 = json.dumps({"model": pilot.MODEL, "reasoning": {"effort": pilot.EFFORT}, "tools": [], "input": "second"}).encode("utf-8")
                self.assertEqual(_post_unix(sock, body2)[0], 429)
                self.assertIn("token_limit", gate.get_cell_summary()["rejections"])

            sock2 = self.tmp / "dup.sock"
            log2 = self.tmp / "dup.jsonl"
            with broker.Broker(
                sock2, "rw-loop", log2, task_id="t2", route=self.route,
                version="gpt-6.3-astra@created=1", profile=pilot.PROFILE,
            ) as gate2:
                body = json.dumps({"model": pilot.MODEL, "reasoning": {"effort": pilot.EFFORT}, "tools": [], "input": "same"}).encode("utf-8")
                self.assertEqual(_post_unix(sock2, body)[0], 200)
                self.assertEqual(_post_unix(sock2, body)[0], 409)
                self.assertIn("duplicate_request", gate2.get_cell_summary()["rejections"])

    def test_broker_stop_preserves_30s_active_generated_drain(self):
        gate = broker.Broker(
            self.tmp / "drain.sock", "rw-loop", self.tmp / "drain.jsonl",
            task_id="t-drain", route=self.route, version="gpt-6.3-astra@created=1", profile=pilot.PROFILE,
        )
        gate.start()
        gate.active_generated = True
        with patch.object(gate.idle, "wait", return_value=True) as mock_wait:
            gate.stop()
            mock_wait.assert_called_once_with(30.0)


class TestContainerGradingAndP0P1Regressions(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cp-pilot-test-"))
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", str(self.tmp)], check=False))

    def test_p0_1_dockerfile_forbids_baked_solver_transport_broker_dirs(self):
        dockerfile = (Path(__file__).resolve().parent / "Dockerfile").read_text(encoding="utf-8")
        # Only inspect non-comment lines so security comment mentions do not false-trigger.
        code_lines = [ln for ln in dockerfile.splitlines() if ln.strip() and not ln.lstrip().startswith("#")]
        code_body = "\n".join(code_lines)
        for forbidden in ("/opt/solver", "/opt/rw-transport", "/run/broker"):
            self.assertNotIn(forbidden, code_body, f"Dockerfile must NOT bake {forbidden} into image")
        for required in ("node:24-bookworm-slim", "python3-pytest", "ripgrep", "git", "tsx", "vitest", "mkdir -p /workspace"):
            self.assertIn(required, code_body)

    def test_p0_2_docker_cp_passes_literal_trailing_dot_slash(self):
        src_dir = self.tmp / "fixture_dir"
        src_dir.mkdir()
        captured: list[tuple[str, ...]] = []

        def fake_run(*cmd, **kw):
            captured.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

        sess = pilot.LiveDockerSession(CID_A, "/workspace/repo")
        with patch.object(pilot, "run_cmd", side_effect=fake_run):
            sess.copy_in(src_dir, "/workspace/repo", contents_only=True)
            sess.copy_in(self.tmp / "model.patch", "/tmp/model.patch", contents_only=False)

        self.assertEqual(captured[0][0:2], ("docker", "cp"))
        self.assertTrue(captured[0][2].endswith("/."), f"expected trailing '/.' in docker cp source, got {captured[0][2]!r}")
        self.assertEqual(captured[0][2], f"{src_dir.resolve()}/.")
        self.assertEqual(captured[0][3], f"{CID_A}:/workspace/repo")
        self.assertFalse(captured[1][2].endswith("/."))

    def test_p0_3_protected_patch_rejection_base_tree_check_and_positive_tests(self):
        base_dir = self.tmp / "fixture"
        (base_dir / "tests").mkdir(parents=True)
        (base_dir / "app.py").write_text("x = 1\n", encoding="utf-8")
        (base_dir / "tests" / "test_reg.py").write_text("assert True\n", encoding="utf-8")
        heldout_dir = self.tmp / "heldout"
        (heldout_dir / "tests").mkdir(parents=True)
        (heldout_dir / "tests" / "test_heldout.py").write_text("assert True\n", encoding="utf-8")
        base_sha = pilot.sha256_tree(base_dir, ignore_names=pilot.CLEAN_COPY_IGNORE)

        task = pilot.TaskSpec(
            id="py-smoke", benchmark="rw_native", language="python",
            prompt="fix", prompt_sha256=broker.digest(b"fix"), image=IMG_SHA,
            eval_cmd="python3 -m unittest discover -s tests",
            fixture_dir=base_dir, heldout_dir=heldout_dir,
            protected_test_globs=("tests/**",),
        )
        plan = pilot.VerifierPlan(
            mode="in_image_cmd", verifier_image=IMG_SHA, workdir="/workspace/repo",
            command=("/bin/sh", "-lc", task.eval_cmd), timeout_s=60, tests_sha256="e" * 64,
            base_dir=base_dir, base_dir_sha256=base_sha, overlay_dir=heldout_dir,
            protected_test_globs=("tests/**",), parse_result=pilot.parse_positive_test_execution,
        )

        # Reject patches touching tests, runner configs, or local Python/Node runner shadowing files.
        for bad_path in (
            "tests/test_reg.py",
            "package.json",
            "vitest.config.ts",
            "tsconfig.json",
            "pytest.ini",
            "pyproject.toml",
            "conftest.py",
            "pytest.py",
            "unittest.py",
            "sitecustomize.py",
            "usercustomize.py",
            "shadow.pth",
            "_pytest/runner.py",
            "pytest/main.py",
            "unittest/case.py",
            "node_modules/vitest/index.js",
            "pkg/node_modules/foo/index.js",
        ):
            bad_patch = (
                f"diff --git a/{bad_path} b/{bad_path}\n"
                f"--- a/{bad_path}\n+++ b/{bad_path}\n@@ -1 +1 @@\n-a\n+b\n"
            ).encode("utf-8")
            bad_art = pilot.PatchArtifact(bad_patch, broker.digest(bad_patch), "c" * 40, "d" * 40)
            with patch.object(pilot, "open_grade_session") as mock_open:
                rec = pilot.grade_patch_in_fresh_container(task, bad_art, plan, self.tmp / f"bad-{bad_path.replace('/', '_')}")
                mock_open.assert_not_called()
            self.assertEqual(rec["reward"], 0)
            self.assertEqual(rec["detail"], "protected_path_violation")
            self.assertIn(bad_path, rec["violations"])

        # Reject path traversal in patch headers.
        trav_patch = b"diff --git a/../evil.py b/../evil.py\n--- a/../evil.py\n+++ b/../evil.py\n"
        self.assertTrue(pilot.find_protected_patch_violations(trav_patch))

        # Positive test execution parser rejects 0-test runs AND all-skipped / failed runs on exit 0.
        self.assertEqual(pilot.parse_positive_test_execution(0, b"Ran 0 tests in 0.000s\nOK\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"Ran 5 tests in 0.001s\n\nOK (skipped=5)\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"Ran 5 tests in 0.001s\n\nOK (skipped=5)\n", b"").detail, "all_tests_skipped")
        self.assertEqual(pilot.parse_positive_test_execution(0, b"Ran 5 tests in 0.001s\n\nFAILED (failures=1)\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"no tests ran in 0.01s\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"5 skipped in 0.01s\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"5 skipped in 0.01s\n", b"").detail, "all_tests_skipped")
        self.assertEqual(pilot.parse_positive_test_execution(0, b"1 failed, 4 passed in 0.01s\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"tests 0\npass 0\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"tests 5\npass 0\nskipped 5\nfail 0\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"Tests  5 skipped (5)\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"Tests  1 failed | 4 passed (5)\n", b"").reward, 0)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"", b"").reward, 0)

        # Positive passed test runs with zero failures succeed.
        self.assertEqual(pilot.parse_positive_test_execution(0, b"Ran 7 tests in 0.01s\nOK\n", b"").reward, 1)
        partial_skip = pilot.parse_positive_test_execution(0, b"Ran 5 tests in 0.01s\n\nOK (skipped=2)\n", b"")
        self.assertEqual(partial_skip.reward, 1)
        self.assertEqual(partial_skip.tests_executed, 3)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"5 passed in 0.02s\n", b"").reward, 1)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"tests 4\npass 4\nfail 0\n", b"").reward, 1)
        self.assertEqual(pilot.parse_positive_test_execution(0, b"Tests  6 passed (6)\n", b"").reward, 1)

        # Verify base_tree mismatch raises fail-closed ValueError during grading.
        good_patch = b"diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
        good_art = pilot.PatchArtifact(good_patch, broker.digest(good_patch), "c" * 40, "d" * 40)

        @contextlib.contextmanager
        def fake_open_grade(t, p):
            yield unittest.mock.Mock(cid="g-0", workdir=p.workdir)

        with (
            patch.object(pilot, "open_grade_session", side_effect=fake_open_grade),
            patch.object(pilot, "_init_git_workspace", return_value=("c" * 40, "f" * 40)),
        ):
            with self.assertRaises(ValueError):
                pilot.grade_patch_in_fresh_container(task, good_art, plan, self.tmp / "tree_mismatch")

    def test_p0_4_empty_broker_log_and_measure_cell_fail_closed(self):
        empty_log = self.tmp / "empty.jsonl"
        empty_log.write_bytes(b"")
        self.assertEqual(pilot.audit_requests(empty_log, pilot.PROFILE), ["empty_requests_log"])
        self.assertEqual(pilot.audit_requests(self.tmp / "missing.jsonl", pilot.PROFILE), ["missing_requests_log"])

        # Zero generations / zero tokens -> fail closed.
        zero_summary = {
            "usage": make_usage(uncached=0, output=0),
            "usage_complete": True,
            "infra_errors": [],
            "calls": 0,
            "tool_calls": 0,
            "rejections": [],
        }
        _, issues0 = pilot.measure_cell(
            "rw-loop", zero_summary, 5.0, 0, profile=pilot.PROFILE, max_calls=24, wall_limit_s=600
        )
        self.assertIn("invalid_generation_count", issues0)
        self.assertIn("invalid_or_excessive_tokens", issues0)

        # Abnormal exit (exit=1 without hitting timeout or limit) -> fail closed.
        ok_summary = {
            "usage": make_usage(uncached=1000, output=200),
            "usage_complete": True,
            "infra_errors": [],
            "calls": 1,
            "tool_calls": 2,
            "rejections": [],
        }
        _, issues_abn = pilot.measure_cell(
            "rw-loop", ok_summary, 5.0, 1, profile=pilot.PROFILE, max_calls=24, wall_limit_s=600
        )
        self.assertIn("abnormal_solver_exit", issues_abn)

        # Unexpected broker rejection (duplicate_request) -> fail closed.
        dup_summary = dict(ok_summary, rejections=["duplicate_request"])
        _, issues_dup = pilot.measure_cell(
            "rw-loop", dup_summary, 5.0, 0, profile=pilot.PROFILE, max_calls=24, wall_limit_s=600
        )
        self.assertTrue(any(i.startswith("unexpected_broker_rejection:") for i in issues_dup))

        # rw-loop tool overrun from rw_result.json -> fail closed.
        _, issues_tools = pilot.measure_cell(
            "rw-loop", ok_summary, 5.0, 0, profile=pilot.PROFILE, max_calls=24, wall_limit_s=600,
            rw_result={"toolCalls": 49},
        )
        self.assertIn("tool_call_overrun", issues_tools)

        # Clean valid completion -> zero issues.
        measured, issues_ok = pilot.measure_cell(
            "rw-loop", ok_summary, 5.0, 0, profile=pilot.PROFILE, max_calls=24, wall_limit_s=600
        )
        self.assertEqual(issues_ok, [])
        self.assertEqual(measured["cell_outcome"], "complete")

    def test_p1_5_codex_code_mode_host_required_and_manifest_complete(self):
        for name in ("rw", "codex", "rg", "rw-guest-helper"):
            p = self.tmp / name
            p.write_bytes(f"bin-{name}".encode())

        args_missing = pilot.parse_args([
            "--out", str(self.tmp / "out"),
            "--rw-bin", str(self.tmp / "rw"),
            "--codex-bin", str(self.tmp / "codex"),
            "--rg-bin", str(self.tmp / "rg"),
            "--guest-helper", str(self.tmp / "rw-guest-helper"),
        ])
        with contextlib.ExitStack() as stack:
            with self.assertRaises(ValueError):
                pilot.stage_solver_bundle(args_missing, stack)

        # Once codex-code-mode-host exists, staging succeeds and records its SHA-256.
        host_bin = self.tmp / "codex-code-mode-host"
        host_bin.write_bytes(b"bin-codex-host")
        with contextlib.ExitStack() as stack:
            solver_dir, helper_path, digests = pilot.stage_solver_bundle(args_missing, stack)
            self.assertTrue((solver_dir / "codex-code-mode-host").is_file())
            self.assertEqual(digests["codex-code-mode-host"], pilot.sha256_file(host_bin))
            self.assertEqual(digests[pilot.HELPER_NAME], pilot.sha256_file(helper_path))

        native = pilot.NativeTasksAdapter(pilot.BENCH_DIR / "tasks.jsonl", IMG_SHA)
        tasks = native.load_tasks(languages=["python", "typescript"])[:2]
        off_rates = scorer.resolve_model_rates("gpt-6.2-sol")
        manifest = pilot.build_freeze_manifest(
            args=args_missing,
            adapter=native,
            image_digest=IMG_SHA,
            profile=pilot.PROFILE,
            official_rates=off_rates,
            logical_rates=scorer.logical_rates_for(off_rates),
            version="gpt-6.2-sol@created=1",
            route_digest="sha256:abc",
            solver_sha256=digests,
            tasks=tasks,
            order=pilot.build_schedule(tasks),
        )
        self.assertIn("codex-code-mode-host", manifest["solver_sha256"])
        self.assertEqual(set(manifest["harness_sha256"].keys()), {"pilot.py", "scorer.py", "broker.py", "uds_bridge.py", "Dockerfile"})
        self.assertEqual(set(manifest["task_digests"].keys()), {t.id for t in tasks})
        self.assertEqual(manifest["rates_official"]["uncached"], 2000)
        # Verify frozen eval/verify commands and rw invocation parameters are recorded.
        for t in tasks:
            self.assertEqual(manifest["task_digests"][t.id]["verify_command"], t.verify_cmd)
            self.assertEqual(manifest["task_digests"][t.id]["eval_command"], t.eval_cmd)
        self.assertEqual(
            manifest["rw_invocation"],
            {
                "terminal_mode": False,
                "max_turns": pilot.PROFILE.max_calls,
                "max_tool_calls": pilot.PROFILE.max_tool_calls,
                "token_limit": pilot.PROFILE.token_limit,
                "budget": args_missing.budget,
                "image": args_missing.image,
                "image_digest": IMG_SHA,
            },
        )
        # Re-verification passes when unchanged and fails closed if any frozen file mutates mid-run.
        order = pilot.build_schedule(tasks)
        pilot.verify_freeze_manifest_unchanged(
            manifest,
            args=args_missing,
            adapter=native,
            image_digest=IMG_SHA,
            profile=pilot.PROFILE,
            official_rates=off_rates,
            logical_rates=scorer.logical_rates_for(off_rates),
            version="gpt-6.2-sol@created=1",
            route_digest="sha256:abc",
            tasks=tasks,
            order=order,
        )
        host_bin.write_bytes(b"mutated-mid-run")
        with self.assertRaises(ValueError):
            pilot.verify_freeze_manifest_unchanged(
                manifest,
                args=args_missing,
                adapter=native,
                image_digest=IMG_SHA,
                profile=pilot.PROFILE,
                official_rates=off_rates,
                logical_rates=scorer.logical_rates_for(off_rates),
                version="gpt-6.2-sol@created=1",
                route_digest="sha256:abc",
                tasks=tasks,
                order=order,
            )

    def test_p1_6_polyglot_default_languages_and_explicit_gating(self):
        # Suite-specific default --languages: polyglot -> python, native -> python,typescript.
        poly_args = pilot.parse_args([
            "--suite", "polyglot",
            "--out", str(self.tmp / "out-poly"),
            "--rw-bin", "/tmp/rw", "--codex-bin", "/tmp/codex", "--rg-bin", "/tmp/rg",
        ])
        self.assertEqual(poly_args.languages, "python")
        nat_args = pilot.parse_args([
            "--suite", "native",
            "--out", str(self.tmp / "out-nat"),
            "--rw-bin", "/tmp/rw", "--codex-bin", "/tmp/codex", "--rg-bin", "/tmp/rg",
        ])
        self.assertEqual(nat_args.languages, "python,typescript")

        poly_root = self.tmp / "poly"
        ex = poly_root / "python" / "exercises" / "practice" / "two-fer"
        (ex / ".docs").mkdir(parents=True)
        (ex / ".docs" / "instructions.md").write_text("Implement two_fer.\n", encoding="utf-8")
        (ex / "two_fer_test.py").write_text("def test_ok(): assert True\n", encoding="utf-8")

        poly = pilot.AiderPolyglotAdapter(poly_root, IMG_SHA)
        ptasks = poly.load_tasks(languages=poly_args.languages.split(","))
        self.assertEqual(len(ptasks), 1)
        self.assertEqual(ptasks[0].eval_cmd, "python3 -m pytest -q")

        for gated in ("javascript", "typescript", "java", "rust", "go"):
            with self.assertRaises(ValueError):
                poly.load_tasks(languages=[gated])

    def test_double_replay_fresh_container_agreement_and_mismatch(self):
        base_dir = self.tmp / "fixture"
        (base_dir / "tests").mkdir(parents=True)
        (base_dir / "app.py").write_text("x = 1\n", encoding="utf-8")
        (base_dir / "tests" / "test_reg.py").write_text("assert True\n", encoding="utf-8")
        heldout_dir = self.tmp / "heldout"
        (heldout_dir / "tests").mkdir(parents=True)
        (heldout_dir / "tests" / "test_heldout.py").write_text("assert True\n", encoding="utf-8")
        base_sha = pilot.sha256_tree(base_dir, ignore_names=pilot.CLEAN_COPY_IGNORE)

        task = pilot.TaskSpec(
            id="py-smoke", benchmark="rw_native", language="python",
            prompt="fix", prompt_sha256=broker.digest(b"fix"), image=IMG_SHA,
            eval_cmd="python3 -m unittest discover -s tests",
            fixture_dir=base_dir, heldout_dir=heldout_dir,
            protected_test_globs=("tests/**",),
        )
        patch_bytes = b"diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
        artifact = pilot.PatchArtifact(patch_bytes, broker.digest(patch_bytes), "c" * 40, "d" * 40)
        plan = pilot.VerifierPlan(
            mode="in_image_cmd", verifier_image=IMG_SHA, workdir="/workspace/repo",
            command=("/bin/sh", "-lc", task.eval_cmd), timeout_s=60, tests_sha256="e" * 64,
            base_dir=base_dir, base_dir_sha256=base_sha, overlay_dir=heldout_dir,
            protected_test_globs=("tests/**",), parse_result=pilot.parse_positive_test_execution,
        )

        created_sessions: list[str] = []

        class FakeGradeSession:
            def __init__(self, cid: str):
                self.cid = cid
                self.workdir = plan.workdir

            def copy_in(self, host_path, guest_path: str, *, contents_only: bool = False):
                pass

            def exec(self, argv, *, cwd=None, stdin=b"", timeout_s=300, scrub_env=True, check=True):
                argv_list = list(argv)
                if argv_list[:1] == ["git"] and "status" in argv_list:
                    return subprocess.CompletedProcess(argv_list, 0, stdout=b" M app.py\n", stderr=b"")
                if argv_list == list(plan.command):
                    rc = 0 if len(created_sessions) <= 2 else (0 if len(created_sessions) == 3 else 1)
                    out = b"Ran 5 tests in 0.01s\nOK\n" if rc == 0 else b"FAILED\n"
                    return subprocess.CompletedProcess(argv_list, rc, stdout=out, stderr=b"")
                return subprocess.CompletedProcess(argv_list, 0, stdout=b"", stderr=b"")

        @contextlib.contextmanager
        def fake_open_grade(t, p):
            cid = f"fresh-{len(created_sessions)}"
            created_sessions.append(cid)
            yield FakeGradeSession(cid)

        with (
            patch.object(pilot, "open_grade_session", side_effect=fake_open_grade),
            patch.object(pilot, "_init_git_workspace", return_value=("c" * 40, "d" * 40)),
        ):
            reward, matched, receipts = pilot.double_replay_grade(task, artifact, plan, self.tmp / "pass")
            self.assertEqual(reward, 1)
            self.assertTrue(matched)
            self.assertEqual(receipts[0]["tests_executed"], 5)
            self.assertEqual(created_sessions, ["fresh-0", "fresh-1"])

            reward_bad, matched_bad, _ = pilot.double_replay_grade(task, artifact, plan, self.tmp / "mismatch")
            self.assertEqual(reward_bad, 0)
            self.assertFalse(matched_bad)

    def test_solve_and_grade_sessions_enforce_isolation_and_disposal(self):
        task = pilot.TaskSpec(
            id="py-01", benchmark="rw_native", language="python",
            prompt="fix bug", prompt_sha256=broker.digest(b"fix bug"), image=IMG_SHA,
        )
        solver_dir = self.tmp / "solver"
        solver_dir.mkdir()
        helper = self.tmp / pilot.HELPER_NAME
        helper.write_bytes(b"helper")
        dest = self.tmp / "cell"
        dest.mkdir()
        route = broker.Route("cliproxyapi", pilot.ENDPOINT_ID, {"Authorization": "Bearer k"})

        docker_calls: list[tuple[str, ...]] = []

        def fake_docker(*cmd, **kw):
            docker_calls.append(cmd)
            if cmd[0] == "run":
                return CID_A if "-v" in cmd else CID_B
            if cmd[0] == "inspect" and "{{.Image}}" in cmd:
                return IMG_SHA
            if cmd[0] == "inspect" and "{{json .Mounts}}" in cmd:
                if cmd[-1] == CID_A:
                    return json.dumps([
                        {"Destination": "/opt/solver", "RW": False},
                        {"Destination": pilot.HELPER_PATH, "RW": False},
                    ])
                return "[]"
            return ""

        fake_proc = subprocess.CompletedProcess(["docker"], 0, stdout=b"/usr/bin/python3\n", stderr=b"")
        fake_bridge = unittest.mock.Mock()
        fake_bridge.poll.return_value = None
        fake_bridge.stdout = io.BytesIO(b"")
        fake_bridge.stdin = io.BytesIO()
        fake_bridge.stderr = io.BytesIO(b"READY\n")

        with (
            patch.object(pilot, "docker_out", side_effect=fake_docker),
            patch.object(pilot, "run_cmd", return_value=fake_proc),
            patch.object(pilot, "_start_bridge", return_value=fake_bridge),
            patch.object(pilot.uds_bridge, "relay_host", return_value=None),
        ):
            with pilot.open_solve_session(
                task, arm="stock", solver_dir=solver_dir, guest_helper=helper,
                route=route, version="gpt-6.3-astra@created=1", profile=pilot.PROFILE, dest=dest,
            ) as (session, py, gate, links, processes):
                self.assertEqual(session.cid, CID_A)
                self.assertEqual(py, "/usr/bin/python3")

            plan = pilot.VerifierPlan(
                mode="in_image_cmd", verifier_image=IMG_SHA, workdir="/workspace/repo",
                command=("/bin/sh", "-lc", "true"), timeout_s=30, tests_sha256="e" * 64,
                base_dir=self.tmp, base_dir_sha256="f" * 64,
            )
            with pilot.open_grade_session(task, plan) as gsess:
                self.assertEqual(gsess.cid, CID_B)

        self.assertTrue(any(c[:3] == ("rm", "-fv", CID_A) for c in docker_calls))
        self.assertTrue(any(c[:3] == ("rm", "-fv", CID_B) for c in docker_calls))

        # Check codex config and default concurrency == 2.
        cfg = tomllib.loads(pilot.build_codex_config())
        self.assertEqual(cfg["web_search"], "disabled")
        args = pilot.parse_args([
            "--out", str(self.tmp / "out"), "--rw-bin", "/tmp/rw",
            "--codex-bin", "/tmp/codex", "--rg-bin", "/tmp/rg",
        ])
        self.assertEqual(args.concurrency, 2)

    def test_cap_drop_all_container_writable_and_patch_chmod_0644(self):
        # Lock down live-Docker --cap-drop=ALL fixes: _make_container_writable + patch_host.chmod(0o644).
        tree = self.tmp / "perm_tree"
        sub = tree / "sub"
        sub.mkdir(parents=True)
        reg = sub / "data.py"
        exe = sub / "run.sh"
        reg.write_text("x = 1\n", encoding="utf-8")
        exe.write_text("#!/bin/sh\ntrue\n", encoding="utf-8")
        tree.chmod(0o700)
        sub.chmod(0o700)
        reg.chmod(0o600)
        exe.chmod(0o700)

        pilot._make_container_writable(tree)
        self.assertEqual(tree.stat().st_mode & 0o777, 0o777)
        self.assertEqual(sub.stat().st_mode & 0o777, 0o777)
        self.assertEqual(reg.stat().st_mode & 0o777, 0o666)
        self.assertEqual(exe.stat().st_mode & 0o777, 0o777)

        # Verify patch_host is chmod 0o644 even under umask 0o077 before docker cp into fresh grading container.
        base_dir = self.tmp / "fix_perm"
        (base_dir / "tests").mkdir(parents=True)
        (base_dir / "app.py").write_text("x = 1\n", encoding="utf-8")
        (base_dir / "tests" / "test_ok.py").write_text("assert True\n", encoding="utf-8")
        heldout_dir = self.tmp / "held_perm"
        (heldout_dir / "tests").mkdir(parents=True)
        (heldout_dir / "tests" / "test_h.py").write_text("assert True\n", encoding="utf-8")
        base_sha = pilot.sha256_tree(base_dir, ignore_names=pilot.CLEAN_COPY_IGNORE)

        task = pilot.TaskSpec(
            id="py-perm", benchmark="rw_native", language="python",
            prompt="fix", prompt_sha256=broker.digest(b"fix"), image=IMG_SHA,
            eval_cmd="python3 -m unittest", fixture_dir=base_dir, heldout_dir=heldout_dir,
            protected_test_globs=("tests/**",),
        )
        patch_bytes = b"diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
        artifact = pilot.PatchArtifact(patch_bytes, broker.digest(patch_bytes), "c" * 40, "d" * 40)
        plan = pilot.VerifierPlan(
            mode="in_image_cmd", verifier_image=IMG_SHA, workdir="/workspace/repo",
            command=("/bin/sh", "-lc", "python3 -m unittest"), timeout_s=30, tests_sha256="e" * 64,
            base_dir=base_dir, base_dir_sha256=base_sha, overlay_dir=heldout_dir,
            protected_test_globs=("tests/**",), parse_result=pilot.parse_positive_test_execution,
        )

        observed_patch_modes: list[int] = []
        observed_overlay_modes: list[int] = []

        class PermSession:
            cid = CID_B
            workdir = plan.workdir

            def copy_in(self, host_path, guest_path: str, *, contents_only: bool = False):
                p = Path(host_path)
                if guest_path == "/tmp/model.patch":
                    observed_patch_modes.append(p.stat().st_mode & 0o777)
                elif contents_only and (p / "tests" / "test_h.py").is_file():
                    observed_overlay_modes.append((p / "tests" / "test_h.py").stat().st_mode & 0o777)

            def exec(self, argv, *, cwd=None, stdin=b"", timeout_s=300, scrub_env=True, check=True):
                if list(argv)[:1] == ["git"] and "status" in argv:
                    return subprocess.CompletedProcess(argv, 0, stdout=b" M app.py\n", stderr=b"")
                if list(argv) == list(plan.command):
                    return subprocess.CompletedProcess(argv, 0, stdout=b"Ran 2 tests in 0.01s\nOK\n", stderr=b"")
                return subprocess.CompletedProcess(argv, 0, stdout=b"", stderr=b"")

        @contextlib.contextmanager
        def fake_grade(t, p):
            yield PermSession()

        old_umask = os.umask(0o077)
        try:
            with (
                patch.object(pilot, "open_grade_session", side_effect=fake_grade),
                patch.object(pilot, "_init_git_workspace", return_value=("c" * 40, "d" * 40)),
            ):
                rec = pilot.grade_patch_in_fresh_container(task, artifact, plan, self.tmp / "perm_out")
        finally:
            os.umask(old_umask)

        self.assertEqual(rec["reward"], 1)
        self.assertEqual(observed_patch_modes, [0o644])
        self.assertEqual(observed_overlay_modes, [0o666])

    def test_p1_6_literal_protected_paths_do_not_glob_bracket_filenames(self):
        # Bracket filename `src/f[1].ts` must be matched literally, never as glob character class `[1]`.
        patch_bracket = (
            b"diff --git a/src/f[1].ts b/src/f[1].ts\n"
            b"--- a/src/f[1].ts\n+++ b/src/f[1].ts\n@@ -1 +1 @@\n-a\n+b\n"
        )
        patch_f1 = (
            b"diff --git a/src/f1.ts b/src/f1.ts\n"
            b"--- a/src/f1.ts\n+++ b/src/f1.ts\n@@ -1 +1 @@\n-a\n+b\n"
        )
        v_bracket = pilot.find_protected_patch_violations(
            patch_bracket, (), protected_literal_paths=("src/f[1].ts",)
        )
        v_f1 = pilot.find_protected_patch_violations(
            patch_f1, (), protected_literal_paths=("src/f[1].ts",)
        )
        self.assertEqual(v_bracket, ["src/f[1].ts"])
        self.assertEqual(v_f1, [])

    def test_p1_13_setup_no_cat_no_dash_i_stock_cp_retry_and_event_log(self):
        # SOLVE_SETUP_SCRIPT must NEVER contain stdin-blocking `cat > "$CODEX_HOME/config.toml"`.
        self.assertNotIn("cat >", pilot.SOLVE_SETUP_SCRIPT)
        self.assertEqual(pilot.SETUP_TIMEOUT_S, 60)

        # LiveDockerSession.exec omits `-i` when stdin is empty, passes `-i` when stdin is non-empty.
        seen_cmds: list[tuple[tuple[str, ...], float]] = []

        def fake_run_cmd(*cmd, input_bytes=None, timeout=180, check=True):
            seen_cmds.append((cmd, timeout))
            return subprocess.CompletedProcess(cmd, 0, stdout=b"ok", stderr=b"")

        sess = pilot.LiveDockerSession(CID_A, "/workspace/repo")
        with patch.object(pilot, "run_cmd", side_effect=fake_run_cmd):
            sess.exec(["/bin/sh", "-c", "echo hi"], cwd="/tmp", timeout_s=60)
            sess.exec(["/bin/sh", "-c", "cat"], cwd="/tmp", stdin=b"payload", timeout_s=60)
        self.assertNotIn("-i", seen_cmds[0][0])
        self.assertIn("-i", seen_cmds[1][0])

        # open_solve_session:
        # 1) Retries once on transient setup TimeoutExpired before solver disclosure (tears down 1st cid).
        # 2) Uses timeout_s=60 without `-i`.
        # 3) Copies 0644 config.toml via docker cp ONLY for `stock`, NEVER for `rw-loop`.
        # 4) Logs `container_setup` timeout + ok events with `setup_ms` into events.jsonl.
        for arm in ("stock", "rw-loop"):
            out_dir = self.tmp / f"setup_{arm}"
            out_dir.mkdir(parents=True)
            dest = out_dir / "cell"
            dest.mkdir()
            solver_dir = self.tmp / f"sdir_{arm}"
            solver_dir.mkdir(exist_ok=True)
            helper = self.tmp / f"helper_{arm}"
            helper.write_bytes(b"bin")
            task = pilot.TaskSpec(
                id="t1", benchmark="rw_native", language="python",
                prompt="fix", prompt_sha256=broker.digest(b"fix"), image=IMG_SHA,
            )
            route = broker.Route("cliproxyapi", pilot.ENDPOINT_ID, {"Authorization": "Bearer k"})

            rm_calls: list[str] = []
            cp_targets: list[tuple[str, int]] = []
            setup_execs: list[tuple[tuple[str, ...], float]] = []
            attempt_counter = {"n": 0}
            cids = [CID_A, CID_B]

            def fake_docker_out(*cmd, timeout=180, check=True):
                if cmd[0] == "run":
                    idx = attempt_counter["n"]
                    attempt_counter["n"] += 1
                    return cids[idx]
                if cmd[0] == "inspect" and "{{.Image}}" in cmd:
                    return IMG_SHA
                if cmd[0] == "inspect" and "{{json .Mounts}}" in cmd:
                    return json.dumps([
                        {"Destination": "/opt/solver", "RW": False},
                        {"Destination": pilot.HELPER_PATH, "RW": False},
                    ])
                if cmd[0] == "rm":
                    rm_calls.append(cmd[-1])
                    return ""
                return ""

            def fake_exec_or_cp(*cmd, input_bytes=None, timeout=180, check=True):
                if cmd[:2] == ("docker", "cp"):
                    cp_targets.append((cmd[3], Path(cmd[2]).stat().st_mode & 0o777))
                    return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")
                if cmd[:2] == ("docker", "exec"):
                    setup_execs.append((cmd, timeout))
                    if len(setup_execs) == 1:
                        raise subprocess.TimeoutExpired(cmd, timeout)
                    return subprocess.CompletedProcess(cmd, 0, stdout=b"/usr/bin/python3\n", stderr=b"")
                return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

            class DummyProc:
                stdin = io.BytesIO()
                stdout = io.BytesIO()
                stderr = io.BytesIO()
                def poll(self): return None

            old_umask = os.umask(0o077)
            try:
                with (
                    patch.object(pilot, "docker_out", side_effect=fake_docker_out),
                    patch.object(pilot, "run_cmd", side_effect=fake_exec_or_cp),
                    patch.object(pilot, "_start_bridge", return_value=DummyProc()),
                    patch.object(pilot.uds_bridge, "relay_host", return_value=None),
                ):
                    with pilot.open_solve_session(
                        task, arm=arm, solver_dir=solver_dir, guest_helper=helper,
                        route=route, version="v1", profile=pilot.PROFILE,
                        dest=dest, out_dir=out_dir,
                    ) as (live_sess, py, gate, links, procs):
                        self.assertEqual(live_sess.cid, CID_B)
                        self.assertEqual(py, "/usr/bin/python3")
            finally:
                os.umask(old_umask)

            self.assertEqual(len(setup_execs), 2)
            for cmd_tuple, t_out in setup_execs:
                self.assertEqual(t_out, 60)
                self.assertNotIn("-i", cmd_tuple)
            self.assertIn(CID_A, rm_calls)
            if arm == "stock":
                self.assertEqual(len(cp_targets), 1)
                self.assertTrue(cp_targets[0][0].endswith(f":{pilot.HOME_DIR}/.codex/config.toml"))
                self.assertEqual(cp_targets[0][1], 0o644)
            else:
                self.assertEqual(cp_targets, [])

            ev_lines = [json.loads(ln) for ln in (out_dir / "events.jsonl").read_text().splitlines()]
            setup_evs = [e for e in ev_lines if e.get("phase") == "container_setup"]
            self.assertEqual([e["status"] for e in setup_evs], ["timeout", "ok"])
            self.assertEqual([e["attempt"] for e in setup_evs], [1, 2])
            self.assertTrue(all(isinstance(e["setup_ms"], int) and e["setup_ms"] >= 1 for e in setup_evs))

    def test_extract_git_patch_reports_stderr_and_container_state_on_failure(self):
        live = pilot.LiveDockerSession("a" * 64, "/testbed")
        state = pilot.WorkspaceState(
            task_id="t1", workdir="/testbed", base_commit="1" * 40, base_tree="2" * 40
        )
        failed = subprocess.CompletedProcess(
            ("docker", "exec"), 1, stdout=b"", stderr=b"Error response from daemon: container is not running\n"
        )
        with (
            patch.object(pilot, "run_cmd", return_value=failed),
            patch.object(pilot, "docker_out", return_value="exited oom=true rc=137 err="),
        ):
            with self.assertRaises(RuntimeError) as ctx:
                pilot._extract_git_patch(live, state, self.tmp)
        msg = str(ctx.exception)
        self.assertIn("rc=1", msg)
        self.assertIn("oom=true", msg)
        self.assertIn("container is not running", msg)


if __name__ == "__main__":
    unittest.main()
