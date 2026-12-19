"""Offline unit tests for SWE-bench Science v0.2.0 supervisor (Challenge v4.0).

Only synthetic fixtures and excluded smoke task 001 (task_001/task.toml) are read.
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import runpy
import shutil
import subprocess
import sys
import tempfile
import threading
import tomllib
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
SWE_RACE_DIR = HERE.parent / "swe_race"

if __package__:
    from . import runner
    if (HERE / "broker.py").is_file():
        from . import broker
    else:
        if str(SWE_RACE_DIR) not in sys.path:
            sys.path.append(str(SWE_RACE_DIR))
        import broker
else:
    if str(HERE) not in sys.path:
        sys.path.insert(0, str(HERE))
    if not (HERE / "broker.py").is_file() and str(SWE_RACE_DIR) not in sys.path:
        sys.path.append(str(SWE_RACE_DIR))
    import runner
    import broker

SCORER_V4 = Path("/tmp/rw-challenger-v4/public/score.py")
SCIENCE_ROOT = Path("/tmp/rw-swe-science-eval/science")
TASK_001_TOML = SCIENCE_ROOT / "tasks" / "task_001" / "task.toml"

SECRET = "sk-SYNTHETIC-TEST-KEY"
PRIVATE = "PRIVATE-REASONING-CANARY"
ENCRYPTED = "ENC-THOUGHT-SIG-CANARY"
USAGE = dict(
    input_tokens=1234,
    input_tokens_details=dict(cached_tokens=234),
    output_tokens=70,
    output_tokens_details=dict(reasoning_tokens=30),
    total_tokens=1304,
)
BUCKETS = dict(
    uncached=1000,
    cached=234,
    cache_write=0,
    output=40,
    thinking=30,
    total_tokens=1304,
)


def _synthetic_collector(workdir: str) -> str:
    return f"#!/bin/sh\nset -eu\ncd {workdir}\necho synthetic > /logs/artifacts/model.patch\n"


def _write_task_toml(path: Path, workdir: str, collector_cmd: str, timeout_sec: float = 180.0) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    escaped = json.dumps(collector_cmd)
    path.write_text(
        f'[environment]\nworkdir = "{workdir}"\ncpus = 2\nmemory_mb = 8192\n\n'
        f'[verifier]\ntimeout_sec = 1800.0\n'
        f'[[verifier.collect]]\ncommand = {escaped}\ntimeout_sec = {timeout_sec}\nuser = "solver"\n',
        encoding="utf-8",
    )


class ScienceSupervisorTests(unittest.TestCase):
    def synthetic_kit(self, root: Path, n: int):
        args = SimpleNamespace(
            kit=root / "kit",
            science=root / "science",
            out=root / "bundle",
            budget=12000,
            freeze_dir=root / "freeze",
            release=root,
        )
        kit = args.kit
        kit.mkdir()
        ids = [f"{j:03d}" for j in range(100, 100 + n)]
        tasks = []
        for ident in ids:
            workdir = f"/app/task_{ident}"
            task_dir = args.science / "tasks" / f"task_{ident}"
            prompt = task_dir / "instruction.md"
            prompt.parent.mkdir(parents=True)
            prompt.write_text(f"synthetic task {ident}\n", encoding="utf-8")
            collector_cmd = _synthetic_collector(workdir)
            _write_task_toml(task_dir / "task.toml", workdir, collector_cmd)
            collector_sha = hashlib.sha256(collector_cmd.encode("utf-8")).hexdigest()
            tasks.append(
                dict(
                    id=ident,
                    workdir=workdir,
                    cpus=2,
                    memory_mb=4096 if int(ident) % 2 == 0 else 8192,
                    baseline_revision="a" * 40,
                    tree="b" * 40,
                    instruction_sha256=runner.sha(prompt),
                    collector_sha256=collector_sha,
                    environment_image=f"swe-science-v0.2.0-environment:{ident}",
                    environment_manifest=f"sha256:{'1' * 64}",
                    environment_image_id=f"sha256:{'2' * 64}",
                    verifier_image=f"swe-science-v0.2.0-verifier:{ident}",
                    verifier_manifest=f"sha256:{'3' * 64}",
                    verifier_image_id=f"sha256:{'4' * 64}",
                    verifier_timeout_sec=1800,
                )
            )
        (kit / "ids.txt").write_text("".join(i + "\n" for i in ids), encoding="utf-8")
        runner.save(kit / "lock.json", dict(rev="synthetic-v4", tasks=tasks))
        runner.save(kit / "order.json", runner.schedule(ids))
        runner.save(
            kit / "commitment.json",
            dict(
                version="4.0",
                tasks=n,
                revision="synthetic-v4",
                sha256={name: runner.sha(kit / name) for name in ("ids.txt", "lock.json")},
            ),
        )
        for name in ("grade.py", "score.py"):
            (kit / name).touch()
        runner.checksums(kit)
        for name in ("solvers", "prompts", "configs", "runner"):
            folder = args.freeze_dir / name
            folder.mkdir(parents=True)
            (folder / "test").write_text("synthetic", encoding="utf-8")
        freeze_file = root / "implementation-freeze.json"
        runner.save(freeze_file, dict(contract="4.0", files=runner.inventory(args.freeze_dir)))
        runner.save(
            root / "activation.json",
            dict(
                contract="4.0",
                freeze_sha256=runner.sha(freeze_file),
                kit_sha256=runner.sha(kit / "SHA256SUMS"),
            ),
        )
        return args

    def test_kit_locks_v4_commitment_rotation_and_freeze(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = self.synthetic_kit(Path(tmp), 8)
            ids, tasks = runner.kit_locks(args.kit)
            self.assertEqual(len(ids), 8)
            self.assertEqual(set(tasks), set(ids))
            runner.verify_implementation(args)

            # Wrong commitment version rejected.
            commitment = runner.read(args.kit / "commitment.json")
            runner.save(args.kit / "commitment.json", commitment | {"version": "3.0"})
            runner.checksums(args.kit)
            with self.assertRaisesRegex(RuntimeError, "wrong challenge version"):
                runner.kit_locks(args.kit)
            runner.save(args.kit / "commitment.json", commitment)
            runner.checksums(args.kit)

            # Freeze drift detected.
            extra = args.freeze_dir / "extra"
            extra.write_text("unexpected")
            with self.assertRaisesRegex(RuntimeError, "implementation changed"):
                runner.verify_implementation(args)
            extra.unlink()
            (args.freeze_dir / "runner/test").write_text("modified")
            with self.assertRaisesRegex(RuntimeError, "implementation changed"):
                runner.verify_implementation(args)
            (args.freeze_dir / "runner/test").write_text("synthetic")

            # Tampered rotation rejected both by SHA256SUMS and by rotation check.
            runner.save(args.kit / "order.json", runner.schedule(ids)[::-1])
            with self.assertRaisesRegex(RuntimeError, "checksum"):
                runner.kit_locks(args.kit)
            runner.checksums(args.kit)
            with self.assertRaisesRegex(RuntimeError, "activation mismatch"):
                runner.verify_implementation(args)
            with self.assertRaisesRegex(RuntimeError, "rotation"):
                runner.kit_locks(args.kit)

            # Lock commitment mismatch rejected.
            (args.kit / "lock.json").write_text("{}")
            runner.checksums(args.kit)
            with self.assertRaisesRegex(RuntimeError, "commitment"):
                runner.kit_locks(args.kit)

    def test_verify_image_accepts_manifest_or_image_id_amd64(self):
        task = dict(
            environment_image="swe-science-v0.2.0-environment:001",
            environment_manifest="sha256:" + "a" * 64,
            environment_image_id="sha256:" + "b" * 64,
            verifier_image="swe-science-v0.2.0-verifier:001",
            verifier_manifest="sha256:" + "c" * 64,
            verifier_image_id="sha256:" + "d" * 64,
        )
        for kind, good in (
            ("environment", task["environment_manifest"] + " amd64"),
            ("environment", task["environment_image_id"] + " amd64"),
            ("verifier", task["verifier_manifest"] + " amd64"),
            ("verifier", task["verifier_image_id"] + " amd64"),
        ):
            with patch.object(runner, "output", return_value=good):
                runner.verify_image(task, kind)
        for bad in (
            task["environment_manifest"] + " arm64",
            "sha256:" + "f" * 64 + " amd64",
        ):
            with patch.object(runner, "output", return_value=bad):
                with self.assertRaisesRegex(RuntimeError, "environment image mismatch"):
                    runner.verify_image(task, "environment")

    @unittest.skipUnless(TASK_001_TOML.is_file(), "task_001/task.toml unavailable")
    def test_collector_sha256_against_real_task_001_toml(self):
        doc = tomllib.loads(TASK_001_TOML.read_text(encoding="utf-8"))
        cmd_text = doc["verifier"]["collect"][0]["command"]
        expected_sha = hashlib.sha256(cmd_text.encode("utf-8")).hexdigest()
        task = dict(id="001", collector_sha256=expected_sha)

        cmd_bytes, timeout_sec = runner.load_collector(SCIENCE_ROOT, task)
        self.assertEqual(cmd_bytes, cmd_text.encode("utf-8"))
        self.assertEqual(timeout_sec, 180.0)
        self.assertIn(b'test "$(id -u)" -eq 64000', cmd_bytes)
        self.assertIn(b"/logs/artifacts", cmd_bytes)
        self.assertIn(b"-- source/", cmd_bytes)

        with self.assertRaisesRegex(RuntimeError, "collector_sha256 mismatch"):
            runner.load_collector(SCIENCE_ROOT, dict(id="001", collector_sha256="0" * 64))
        with self.assertRaisesRegex(RuntimeError, "missing collector_sha256"):
            runner.load_collector(SCIENCE_ROOT, dict(id="001"))

    def test_validate_grade_science_artifacts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            work = root / "grade"
            (work / "verifier").mkdir(parents=True)
            patch_path = root / "model.patch"
            patch_path.write_bytes(b"diff --git a/source/x.py b/source/x.py\n")
            patch_sha = runner.sha(patch_path)
            task = dict(
                id="001",
                verifier_manifest="sha256:" + "3" * 64,
            )
            revision = "70e7ee5377af2c2b3a99998c69a98a2bf061666f"
            receipt = dict(
                contract="4.0",
                id="001",
                commit=revision,
                verifier_image_digest=task["verifier_manifest"],
                patch_sha256=patch_sha,
                patch_received=True,
                exit=0,
                reward=1,
            )
            runner.save(work / "receipt.json", receipt)
            runner.save(work / "verifier/reward.json", dict(reward=1))
            runner.save(
                work / "verifier/details.json",
                dict(patch_sha256=patch_sha, score_status="pass", private=dict(passed=3, failed=0)),
            )
            (work / "verifier.log").write_text("ok\n", encoding="utf-8")

            self.assertEqual(runner.validate_grade(work, task, patch_path, revision), 1)

            # Contract mismatch rejected.
            runner.save(work / "receipt.json", receipt | {"contract": "3.0"})
            with self.assertRaisesRegex(RuntimeError, "transport"):
                runner.validate_grade(work, task, patch_path, revision)

            # Verifier image digest mismatch rejected.
            runner.save(work / "receipt.json", receipt | {"verifier_image_digest": "sha256:" + "9" * 64})
            with self.assertRaisesRegex(RuntimeError, "transport"):
                runner.validate_grade(work, task, patch_path, revision)

            # Reward mismatch rejected.
            runner.save(work / "receipt.json", receipt)
            runner.save(work / "verifier/reward.json", dict(reward=0))
            with self.assertRaisesRegex(RuntimeError, "reward"):
                runner.validate_grade(work, task, patch_path, revision)

            # Details patch_sha256 mismatch rejected.
            runner.save(work / "verifier/reward.json", dict(reward=1))
            runner.save(work / "verifier/details.json", dict(patch_sha256="0" * 64))
            with self.assertRaisesRegex(RuntimeError, "details"):
                runner.validate_grade(work, task, patch_path, revision)

            # Missing verifier.log rejected.
            runner.save(work / "verifier/details.json", dict(patch_sha256=patch_sha))
            (work / "verifier.log").unlink()
            with self.assertRaisesRegex(RuntimeError, "missing verifier artifacts"):
                runner.validate_grade(work, task, patch_path, revision)

    def test_commands_and_editable_root(self):
        stock_cmd = runner.command("stock", 12000, "/app/task_001")
        self.assertEqual(
            stock_cmd,
            [
                "/opt/solver/opencode",
                "run",
                "--standalone",
                "--auto",
                "--format",
                "json",
                "--title",
                "task",
                "-m",
                "antigravity/gemini-4-neon-high",
            ],
        )
        for arm in ("rw-oneshot", "rw-loop"):
            cmd = runner.command(arm, 12000, "/app/task_001")
            self.assertEqual(cmd[2:4], ["--prompt-file", "-"])
            self.assertEqual(runner.command(arm, 12000, "/app/task_001", True)[2], "-")
            self.assertEqual(cmd[cmd.index("--repo") + 1], "/app/task_001")
            self.assertEqual(cmd[cmd.index("--editable-root") + 1], "source")
            self.assertEqual(cmd[cmd.index("--budget") + 1], "12000")
            self.assertEqual(cmd[cmd.index("--max-turns") + 1], str(broker.CAPS[arm]))
            self.assertEqual(cmd[cmd.index("--model") + 1], "gemini-4-neon-high")
            self.assertEqual(cmd[cmd.index("--result-json") + 1], "/tmp/sol_tmp/rw_result.json")
            self.assertNotIn("--reasoning-effort", cmd)
            self.assertEqual("--no-verify" in cmd, arm == "rw-oneshot")
            if arm == "rw-loop":
                self.assertIn("--hybrid", cmd)
                self.assertIn("--keep-failed", cmd)
                self.assertEqual(cmd[cmd.index("--max-tool-calls") + 1], "24")

    def test_redaction_and_opencode_trajectory_parsing(self):
        events = [
            {
                "type": "reasoning",
                "part": {"type": "reasoning", "text": PRIVATE},
                "encrypted_content": ENCRYPTED,
            },
            {
                "type": "step_finish",
                "part": {"type": "step-finish", "reason": "tool-calls"},
                "reasoning": {"summary": PRIVATE},
            },
            {
                "type": "tool_use",
                "part": {
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": "pytest -q"},
                        "output": "passed",
                        "encrypted_content": ENCRYPTED,
                    },
                },
            },
            {
                "type": "tool_use",
                "part": {
                    "type": "tool",
                    "tool": "shell",
                    "state": {"status": "running", "input": {"command": "pytest -q"}},
                },
            },
            {
                "type": "tool_use",
                "part": {
                    "type": "tool",
                    "tool": "read",
                    "state": {"status": "completed", "input": {"filePath": "/app/task_001/source/a.py"}},
                },
            },
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stdout = b"\n".join(json.dumps(e).encode() for e in events)
            result = dict(
                api_key=SECRET,
                verifyCmd="python3 -m pytest",
                verifyOutput="ok",
                verified=True,
                toolCalls=4,
                toolEvents=[dict(name="verify", output="check result", token=SECRET)],
                compactionEvents=[dict(before=200, after=80)],
                edit_failures=1,
                rollbacks=1,
            )
            stats = runner.trajectory(root, stdout, json.dumps(result).encode())
            self.assertEqual(stats["turns"], 1)
            self.assertEqual(stats["commands"], 2)
            self.assertEqual(stats["rw_result_tool_calls"], 4)
            self.assertEqual(stats["compaction_events"], result["compactionEvents"])
            self.assertEqual((stats["edit_failures"], stats["rollbacks"]), (1, 1))
            tests_log = (root / "public-tests.log").read_text()
            traj_text = (root / "trajectory.jsonl").read_text()
            self.assertIn("pytest -q", tests_log)
            self.assertIn("python3 -m pytest", tests_log)
            for forbidden in (PRIVATE, SECRET, ENCRYPTED):
                self.assertNotIn(forbidden, traj_text)
                self.assertNotIn(forbidden, tests_log)

    def test_rotation_and_replay_cells(self):
        ids = [f"{i:03d}" for i in range(100, 108)]
        order = runner.schedule(ids)
        self.assertEqual(len(order), 24)
        self.assertEqual([c["arm"] for c in order[0:3]], ["stock", "rw-oneshot", "rw-loop"])
        self.assertEqual([c["arm"] for c in order[3:6]], ["rw-oneshot", "rw-loop", "stock"])
        self.assertEqual([c["arm"] for c in order[6:9]], ["rw-loop", "stock", "rw-oneshot"])
        rewards = {(c["arm"], c["id"]): int(c["id"] == ids[0]) for c in order}
        replays = runner.replay_cells(ids, rewards)
        self.assertEqual(len(replays), 6)
        self.assertEqual({c["id"] for c in replays}, set(ids[:2]))

    def test_row_for_reconciliation_and_tool_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cell = dict(id="100", arm="rw-loop")
            dest = runner.directory(root, cell)
            dest.mkdir(parents=True)
            manifest = dict(
                model=broker.MODEL,
                effort=broker.EFFORT,
                provider=broker.PROVIDER,
                endpoint_id=broker.ENDPOINT_ID,
                version=broker.VERSION,
                comparison_scope="route_matched",
                snapshot_unexposed_by_provider=True,
            )
            for emitted, reported in [(24, 2), (2, 25), (25, 2)]:
                raw, usage = broker.normalize(USAGE)
                attempt = dict(
                    generated=True,
                    actual_usd=None,
                    tool_calls=emitted,
                    request_id="req-1",
                    terminal_service_tier=None,
                    response_model=broker.MODEL,
                    usage=usage,
                    raw_usage=raw,
                )
                record = dict(
                    **cell,
                    **manifest,
                    calls=1,
                    tool_calls=emitted,
                    transport_retries=1,
                    pre_gen_retries=1,
                    usage=usage,
                    normalized_usd=broker.price(usage),
                    attempts=[attempt],
                )
                (dest / "requests.jsonl").write_text(json.dumps(record) + "\n")
                runner.save(
                    dest / "resources.json",
                    dict(rw_result_tool_calls=reported, status="frozen", seconds=95.5),
                )
                runner.save(dest / "broker.json", broker.summarize([record]))
                row = runner.row_for(root, cell, manifest, True, 1)
                self.assertEqual(row["tool_calls"], max(emitted, reported))
                self.assertEqual(row["pre_gen_retries"], 1)
                self.assertEqual(row["usage"], BUCKETS)
                if row["tool_calls"] > 24:
                    self.assertEqual(
                        (row["status"], row["cause"], row["reward"]),
                        ("task_failed", "tool_limit", 0),
                    )
                else:
                    self.assertEqual((row["status"], row["reward"]), ("resolved", 1))

    def test_isolated_docker_flags_darwin_and_linux(self):
        task = dict(
            id="100",
            workdir="/app/task_100",
            cpus=2,
            memory_mb=4096,
            environment_image="swe-science-v0.2.0-environment:100",
            environment_manifest="sha256:" + "1" * 64,
            environment_image_id="sha256:" + "2" * 64,
        )
        cell = dict(arm="stock", id="100")
        for platform, dummy in (("darwin", False), ("darwin", True), ("linux", False)):
            with tempfile.TemporaryDirectory(dir="/tmp") as tmp, patch.object(
                runner, "SOCKETS", Path(tmp)
            ), patch.object(runner.sys, "platform", platform):
                captured = []

                def fake_run(*cmd, **kwargs):
                    captured.append(cmd)
                    if cmd[:2] == ("docker", "run"):
                        raise OSError("stop after capturing docker run")
                    return subprocess.CompletedProcess(cmd, 0, b"", b"")

                with patch.object(runner, "run", side_effect=fake_run):
                    with self.assertRaisesRegex(OSError, "stop after capturing"):
                        with runner.isolated(
                            task,
                            cell,
                            Path(tmp) / "solver",
                            Path(tmp) / "req.jsonl",
                            broker.Route(broker.PROVIDER, "http://127.0.0.1:8317/v1", {}),
                            broker.VERSION,
                            dummy=dummy,
                        ):
                            self.fail("unexpected yield")
                docker_run = captured[0]
                self.assertIn("--platform=linux/amd64", docker_run)
                self.assertIn("--pull=never", docker_run)
                self.assertIn("--network=none", docker_run)
                self.assertIn("--cpus=2", docker_run)
                self.assertIn("--memory=4096m", docker_run)
                self.assertIn("--pids-limit=384", docker_run)
                self.assertIn("--cap-drop=ALL", docker_run)
                self.assertIn("--security-opt=no-new-privileges", docker_run)
                self.assertIn("/logs/artifacts:rw,uid=64000,gid=64000,mode=0700", docker_run)
                has_run_broker = any(str(x).endswith(":/run/broker") for x in docker_run)
                self.assertEqual(has_run_broker, platform != "darwin")
                has_app_tmpfs = "/app:rw,uid=64000,gid=64000,mode=0755" in docker_run
                self.assertEqual(has_app_tmpfs, dummy)

    def test_container_execute_preserves_image_env_on_real_cells_and_strips_on_dummy(self):
        captured = []

        def fake_run(*cmd, **kwargs):
            captured.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        with patch.object(runner, "run", side_effect=fake_run):
            runner.Container("c-real-rw", "rw-loop", dummy=False).execute("python3", "-V")
            runner.Container("c-real-stock", "stock", dummy=False).execute("python3", "-V")
            runner.Container("c-dummy", "stock", dummy=True).execute("python3", "-V")

        real_rw, real_stock, dummy_stock = captured
        rw_sh, stock_sh, dummy_sh = real_rw[8], real_stock[8], dummy_stock[8]
        # Real cells preserve image env (PYTHONPATH, OMP_NUM_THREADS, etc.) while unsetting proxies/keys.
        # Ensure all -u flags precede NAME=VALUE assignments for strict POSIX/GNU env parsing.
        self.assertNotIn("env -i", rw_sh)
        self.assertIn("-u OPENAI_API_KEY", rw_sh)
        self.assertIn("-u HTTPS_PROXY", rw_sh)
        self.assertLess(rw_sh.index("-u GOOGLE_API_KEY"), rw_sh.index("PATH="))
        self.assertIn("HOME=/tmp/sol_home", real_rw)
        # Stock prepends /opt/solver to PATH and disables opencode network probes.
        self.assertNotIn("env -i", stock_sh)
        self.assertIn("/opt/solver:", stock_sh)
        self.assertLess(stock_sh.index("-u GOOGLE_API_KEY"), stock_sh.index("PATH="))
        self.assertIn("OPENCODE_DISABLE_AUTOUPDATE=1", real_stock)
        # Dummy preflight uses env -i so zero masked task image env vars leak.
        self.assertIn("exec env -i ", dummy_sh)
        self.assertNotIn("-u ", dummy_sh)

    def test_staged_frozen_runner_layout_imports_cleanly(self):
        with tempfile.TemporaryDirectory() as tmp:
            staged = Path(tmp) / "runner"
            staged.mkdir()
            for name in runner.SOURCE:
                shutil.copyfile(runner.source_file(name), staged / name)
            proc = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    "-c",
                    "import sys; sys.path.insert(0, sys.argv[1]); "
                    "import runner; print(runner.CONTRACT, runner.broker.MODEL)",
                    str(staged),
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(proc.stdout.strip(), "4.0 gemini-4-neon-high")

    def test_concurrency_cli_bounds(self):
        base = ["--kit", "synthetic"]
        self.assertEqual(runner.parse_args(base).concurrency, 1)
        self.assertEqual(runner.parse_args(base + ["--concurrency", "8"]).concurrency, 8)
        for invalid in ("0", "-1", "9", "1.5"):
            with self.subTest(invalid=invalid), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    runner.parse_args(base + ["--concurrency", invalid])

    @unittest.skipUnless(SCORER_V4.is_file(), "external v4 scorer unavailable")
    def test_frozen_synthetic_24_cell_matrix_and_official_v4_scorer(self):
        self.run_matrix(parallel=False)

    @unittest.skipUnless(SCORER_V4.is_file(), "external v4 scorer unavailable")
    def test_parallel_24_cell_freeze_grade_replay_and_official_v4_scorer(self):
        self.run_matrix(parallel=True)

    def run_matrix(self, *, parallel):
        """Exercise full 24-cell freeze, grading, replays, and v4 score.py without holdout access."""
        with tempfile.TemporaryDirectory() as tmp:
            args = self.synthetic_kit(Path(tmp), 8)
            if parallel:
                args.concurrency = runner.parse_args(
                    ["--kit", str(args.kit), "--concurrency", "4"]
                ).concurrency
            out = args.out
            ids, tasks = runner.kit_locks(args.kit)
            order = runner.schedule(ids)
            provider, url, version = runner.CATALOG
            route = broker.Route(provider, url, {})
            effective = dict(
                model_provider=provider,
                comparison_scope="route_matched",
                snapshot_unexposed_by_provider=True,
            )
            digest = "sha256:" + broker.canonical_digest(effective)
            receipt = dict(id=broker.MODEL, owned_by=broker.PROVIDER, route_digest=digest)
            evidence = (version, receipt, effective, digest)
            manifest = runner.prepare_bundle(args, order, route, evidence, {})
            self.assertEqual(manifest["contract"], "4.0")
            self.assertEqual(manifest["concurrency"], 4 if parallel else 1)
            self.assertEqual(manifest["benchmark"], "SWE-bench Science v0.2.0")
            self.assertEqual(runner.read(out / "configs/opencode.json"), runner.OPENCODE_CONFIG)
            self.assertEqual(
                runner.read(out / "pricing.json")["usd_per_million"],
                dict(uncached=1.25, cached=0.125, cache_write=1.25, output=10.0, thinking=10.0),
            )
            self.assertEqual((out / "prompts/templates/test").read_text(), "synthetic")
            self.assertIn("--science", (out / "reproduce.sh").read_text())
            for name in runner.RELEASE_FILES:
                self.assertEqual(runner.sha(out / name), runner.sha(args.release / name))
            raw, usage = broker.normalize(USAGE)

            first_four = threading.Barrier(4, timeout=10)
            fifth_started = threading.Event()

            def retries_for(cell):
                return int(parallel or (cell["arm"] == "stock" and cell["id"] == ids[0]))

            @contextlib.contextmanager
            def synthetic_container(task, cell, solver, log, *rest):
                if parallel:
                    index = order.index(cell)
                    if index < 4:
                        first_four.wait()
                    # Slot five can only start after another worker has finished.
                    if index == 0:
                        self.assertTrue(fifth_started.wait(10))
                    if index == 4:
                        fifth_started.set()
                count = 2 if cell["arm"] == "rw-loop" else 0
                retries = retries_for(cell)
                attempts = []
                if retries:
                    attempts.append(
                        dict(
                            status_code=200,
                            request_id="req-retry",
                            generated=False,
                            tool_calls=0,
                            usage=broker.aggregate([]),
                            actual_usd=None,
                            error="http_429_sse",
                            error_code=429,
                            error_status="RESOURCE_EXHAUSTED",
                            retry_wait_seconds=30,
                            infra_error=True,
                            retryable=True,
                        )
                    )
                attempts.append(
                    dict(
                        response_model=broker.MODEL,
                        provisional_service_tier=None,
                        terminal_service_tier=None,
                        actual_usd=None,
                        tool_calls=count,
                        request_id=f"req-{order.index(cell)}",
                        generated=True,
                        raw_usage=raw,
                        usage=usage,
                    )
                )
                record = {
                    key: manifest[key]
                    for key in ("model", "effort", "version", "endpoint_id", "provider")
                }
                record.update(
                    **cell,
                    calls=1,
                    tool_calls=count,
                    transport_retries=retries,
                    pre_gen_retries=retries,
                    usage=usage,
                    normalized_usd=broker.price(usage),
                    attempts=attempts,
                )
                gate = Mock()
                gate.get_cell_summary.return_value = broker.summarize([record])
                container = Mock()
                container.collect_patch.return_value = b"diff --git a/source/x.py b/source/x.py\n"
                container.execute.side_effect = [
                    SimpleNamespace(returncode=0, stdout=b"", stderr=b""),
                    SimpleNamespace(stdout=b'{"toolCalls":3}'),
                ]
                yield container, gate, b"isolated", task["baseline_revision"]
                runner.append(log, record)

            with patch.object(runner, "isolated", synthetic_container), patch.object(
                broker, "load_route", return_value=route
            ), patch.object(
                broker, "attest_route_evidence", return_value=evidence
            ), contextlib.redirect_stdout(io.StringIO()) as stdout:
                runner.freeze(args, tasks, order, None, route, version)

            progress = stdout.getvalue().splitlines()
            self.assertCountEqual(progress, [
                f"Freezing slot {state} {i}/24"
                for i in range(1, 25) for state in ("started", "done")
            ])
            if parallel:
                self.assertLess(progress.index("Freezing slot started 5/24"),
                                progress.index("Freezing slot done 1/24"))
            self.assertEqual(runner.verify_freeze(args, order), (manifest, True))
            expected_order = runner.read(out / "order.json")

            def assert_order(records):
                self.assertEqual([dict(arm=r["arm"], id=r["id"]) for r in records], expected_order)

            assert_order(runner.read(out / "frozen.json")["cells"])
            assert_order(runner.lines(out / "requests.jsonl"))
            self.assertTrue(runner.route_matches(out, manifest))
            for change in (dict(owned_by="other"), dict(route_digest="changed"), dict(id="other")):
                runner.save(out / "route_post.json", receipt | change)
                self.assertFalse(runner.route_matches(out, manifest))
            runner.save(out / "route_post.json", receipt)

            calls = []
            calls_lock = threading.Lock()
            v4_score = runpy.run_path(str(SCORER_V4))["score"]
            modify_freeze = False

            def simulate(*cmd, **kwargs):
                if str(cmd[2]).endswith("grade.py"):
                    _, flag, _, science_arg, ident, frozen_patch, target = cmd
                    self.assertEqual(flag, "-B")
                    self.assertEqual(science_arg, args.science)
                    with calls_lock:
                        index = len(calls)
                        calls.append(ident)
                    if parallel and (index < 4 or 24 <= index < 28):
                        first_four.wait()  # Require four simultaneous grades and four replays.
                    reward = int(ident in ids[:2])
                    patch_sha = runner.sha(frozen_patch)
                    (target / "verifier").mkdir(parents=True)
                    runner.save(
                        target / "receipt.json",
                        dict(
                            contract="4.0",
                            id=ident,
                            commit="synthetic-v4",
                            verifier_image_digest=tasks[ident]["verifier_manifest"],
                            patch_sha256=patch_sha,
                            patch_received=True,
                            exit=0,
                            reward=reward,
                        ),
                    )
                    runner.save(target / "verifier/reward.json", dict(reward=reward))
                    runner.save(
                        target / "verifier/details.json",
                        dict(patch_sha256=patch_sha, score_status="pass" if reward else "fail"),
                    )
                    (target / "verifier.log").write_text("synthetic verifier log\n")
                    return subprocess.CompletedProcess(cmd, 0, b"", b"")
                self.assertEqual(cmd[1], "-B")
                self.assertEqual(cmd[2], args.kit / "score.py")
                rows = runner.lines(cmd[3])
                if modify_freeze:
                    (args.freeze_dir / "runner/test").write_text("drift")
                return subprocess.CompletedProcess(
                    cmd, 0, json.dumps(v4_score(rows, ids)).encode()
                )

            with patch.object(runner, "run", side_effect=simulate):
                self.assertTrue(runner.grade_all(args, ids, tasks, order))
                # 24 cells + 6 solved replays + 3 first-failure replays = 33
                self.assertEqual(len(calls), 33)
                rows = runner.lines(out / "runs.jsonl")
                self.assertEqual(len(rows), 24)
                assert_order(rows)
                events = [item["event"] for item in runner.lines(out / "events.jsonl")]
                for name in ("setup", "setup_ready", "disclose", "frozen", "grade"):
                    self.assertEqual(events.count(name), 24)
                self.assertEqual(events.count("replay"), 9)
                errors = runner.lines(out / "errors.jsonl")
                self.assertCountEqual([e["cause"] for e in errors],
                                      ["http_429_sse"] * (24 if parallel else 1)
                                      + ["verifier_reward_zero"] * 18)
                for row in rows:
                    self.assertEqual(row["tool_calls"], 3 if row["arm"] == "rw-loop" else 0)
                    self.assertEqual(row["pre_gen_retries"], retries_for(row))
                # Verify verifier/details.json copied to both grade and replay outputs.
                first_dest = runner.directory(out, order[0])
                for artifact in runner.ARTIFACTS:
                    self.assertTrue((first_dest / artifact).is_file())
                    self.assertTrue((first_dest / "replay" / artifact).is_file())
                scores = runner.read(out / "summary.json")
                self.assertEqual(scores["contract"], "4.0")
                self.assertEqual(scores["benchmark"], "SWE-bench Science v0.2.0")
                expected_cell_units = (
                    1000 * 1250 + 234 * 125 + 0 * 1250 + 40 * 10000 + 30 * 10000
                )
                self.assertEqual(
                    scores["totals"]["stock"]["usd"], expected_cell_units * 8 / 1_000_000_000
                )
                self.assertEqual(scores["totals"]["stock"]["tokens"], 8 * 1304)
                self.assertTrue((out / "SHA256SUMS").is_file())

                # Post-grading freeze tamper check catches drift.
                modify_freeze = True
                with self.assertRaisesRegex(RuntimeError, "implementation changed"):
                    runner.grade_all(args, ids, tasks, order)
                (args.freeze_dir / "runner/test").write_text("synthetic")
                (runner.directory(out, order[-1]) / "model.patch").write_text("changed")
                with self.assertRaisesRegex(RuntimeError, "frozen patch changed"):
                    runner.grade_all(args, ids, tasks, order)


if __name__ == "__main__":
    unittest.main()
