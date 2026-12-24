"""Offline unit tests for Phase 2 real-repo Tier 2 SWE-Live adapter.

Zero Docker pulls, zero network calls, zero live LLM endpoints.
Covers all 5 P0 blockers and 8 P1 items from cross-family audit:
- P0 #1: Unconditional admission enforcement on paid --suite swe-live runs + receipt validation.
- P0 #2: Crash-after-pass rejection (exit < 0, 124, >= 126) + required runner completion footer/schema.
- P0 #3: Exact 1-to-1 test identity (zero fuzzy suffix matching; fail-closed on ambiguous/duplicate IDs).
- P0 #4: Strict negative control in --admit-gold-smoke (rejects test_patch fail, 0 tests, crash, P2P fail,
         missing explicit F2P failure) + strict positive gold control (exit 0, 100% F2P + 100% P2P).
- P0 #5: OCI identity bound strictly to manifest.config.digest (never trusts arbitrary local tag;
         verifies image ID match before solve and grade).
- P1 #6: Literal test-patch & report-path protection (brackets like f[1].ts never globbed) + post-apply check.
- P1 #7: Stale report pre-clearing + non-zero/empty print_cmds fail-closed + sealed print output slicing.
- P1 #8: Clean git stdout redirection + nested .git/reflog removal + contamination audit.
- P1 #9: Revision-pinned HF fetch (&revision=..., x-revision header enforcement, cached revision check).
- P1 #10: Streaming byte cap on OCI downloads + pre/post expanded-image disk headroom checks.
- P1 #11: Harness-owned tag prefix enforcement, partial load cleanup, and verified docker image rm.
- P1 #12: --cap-drop=ALL permissions preflight in --admit-gold-smoke.
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

if __package__:
    from . import pilot, swe_adapter as sa
else:
    import pilot
    import swe_adapter as sa

broker = pilot.broker
DATASET_REV = "34d5a58864acf91613740a09ec5d205228dcfa39"
IMG_DIGEST = "sha256:" + "a" * 64
LOADED_IMG_ID = "sha256:" + "b" * 64
WRONG_IMG_ID = "sha256:" + "f" * 64
BASE_COMMIT = "1" * 40
BASE_TREE = "2" * 40


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _valid_admission_receipt(
    *,
    iid: str = "org__repo-100",
    rev: str = DATASET_REV,
    oci_manifest_digest: str = f"sha256:{0:064x}",
    prompt_sha256: str = "",
    gold_patch_sha256: str = "",
    test_patch_sha256: str = "",
    verifier_image: str = LOADED_IMG_ID,
    elapsed_ms: int = 1200,
    elapsed_s: float = 1.2,
) -> dict[str, object]:
    return {
        "task_id": iid,
        "verifier_image": verifier_image,
        "verified_config_digest": verifier_image,
        "oci_manifest_digest": oci_manifest_digest,
        "tests_sha256": test_patch_sha256,
        "prompt_sha256": prompt_sha256,
        "gold_patch_sha256": gold_patch_sha256,
        "test_patch_sha256": test_patch_sha256,
        "verifier_limit_s": sa.DEFAULT_VERIFIER_TIMEOUT_S,
        "resolved_dataset_revision": rev,
        "permissions_preflight_ok": True,
        "contamination_audit_ok": True,
        "negative_control": {
            "task_id": iid,
            "verifier_image": verifier_image,
            "tests_sha256": test_patch_sha256,
            "reward": 0,
            "exit_code": 1,
            "test_patch_applied": True,
            "report_complete": True,
            "tests_executed": 2,
            "f2p_failed_count": 1,
            "f2p_explicit_failed_count": 1,
            "p2p_failed_count": 0,
            "elapsed_ms": elapsed_ms,
            "elapsed_s": elapsed_s,
            "detail": "f2p_failed:1/1",
        },
        "positive_control": {
            "task_id": iid,
            "verifier_image": verifier_image,
            "tests_sha256": test_patch_sha256,
            "reward": 1,
            "exit_code": 0,
            "test_patch_applied": True,
            "report_complete": True,
            "tests_executed": 2,
            "f2p_failed_count": 0,
            "p2p_failed_count": 0,
            "elapsed_ms": elapsed_ms,
            "elapsed_s": elapsed_s,
            "detail": "ok",
        },
    }


def _write_synthetic_manifest_and_cache(
    root: Path,
    *,
    created_at: str = "2026-03-15T10:00:00Z",
    compressed_bytes: int = 900_000_000,
    language: str = "python",
    log_parser_kind: str = "pytest_ra",
    admitted: bool = False,
    admission_receipt: dict[str, object] | None = None,
    embed_spoiler: bool = False,
    extra_tasks: int = 0,
    test_patch_override: str | None = None,
    test_cmds: list[str] | None = None,
    print_cmds: list[str] | None = None,
    cache_revision: str = DATASET_REV,
) -> tuple[Path, Path]:
    cache_dir = root / "cache"
    rows_dir = cache_dir / "rows"
    rows_dir.mkdir(parents=True, exist_ok=True)

    tasks = []
    for i in range(1 + extra_tasks):
        iid = f"org__repo-{100 + i}"
        prompt = f"Fix bug {i} in app.py"
        gold = f"diff --git a/src/app.py b/src/app.py\n--- a/src/app.py\n+++ b/src/app.py\n@@ -1 +1 @@\n-x = {i}\n+x = {i+1}\n"
        test_patch = test_patch_override or (
            "diff --git a/tests/test_app.py b/tests/test_app.py\n"
            "--- a/tests/test_app.py\n+++ b/tests/test_app.py\n@@ -1 +1 @@\n-assert False\n+assert True\n"
        )
        pilot.save_json(
            rows_dir / f"{iid}.json",
            {
                "instance_id": iid,
                "dataset_revision": cache_revision,
                "base_commit": BASE_COMMIT,
                "problem_statement": prompt,
                "gold_patch": gold,
                "test_patch": test_patch,
            },
        )
        entry: dict[str, object] = {
            "instance_id": iid,
            "dataset": "nebius/SWE-rebench-leaderboard",
            "dataset_revision": DATASET_REV,
            "split": "2026_03",
            "row_index": i,
            "repo": "org/repo",
            "language": language,
            "base_commit": BASE_COMMIT,
            "created_at": created_at,
            "image_name": f"swerebench/sweb.eval.x86_64.org_1776_repo-{100 + i}:latest",
            "oci_manifest_digest": f"sha256:{i:064x}",
            "compressed_bytes": compressed_bytes,
            "workdir": "/testbed",
            "rebuild_cmds": [],
            "test_cmds": test_cmds if test_cmds is not None else ["pytest -rA tests/test_app.py"],
            "print_cmds": print_cmds if print_cmds is not None else [],
            "log_parser_kind": log_parser_kind,
            "fail_to_pass": ["tests/test_app.py::test_fix"],
            "pass_to_pass": ["tests/test_app.py::test_existing"],
            "prompt_sha256": _sha(prompt),
            "gold_patch_sha256": _sha(gold),
            "test_patch_sha256": _sha(test_patch),
        }
        if admitted:
            entry["admitted"] = True
            entry["verified_image_id"] = LOADED_IMG_ID
            entry["verified_config_digest"] = LOADED_IMG_ID
            entry["admission_receipt"] = (
                admission_receipt
                if admission_receipt is not None
                else _valid_admission_receipt(
                    iid=iid,
                    oci_manifest_digest=str(entry["oci_manifest_digest"]),
                    prompt_sha256=str(entry["prompt_sha256"]),
                    gold_patch_sha256=str(entry["gold_patch_sha256"]),
                    test_patch_sha256=str(entry["test_patch_sha256"]),
                )
            )
        if embed_spoiler:
            entry["gold_patch"] = gold
        tasks.append(entry)

    manifest_path = root / "manifest.json"
    pilot.save_json(
        manifest_path,
        {
            "schema_version": "1.0",
            "cutoff_created_at": "2026-01-01",
            "max_compressed_bytes": sa.DEFAULT_MAX_COMPRESSED_BYTES,
            "dataset_revisions": {"nebius/SWE-rebench-leaderboard": DATASET_REV},
            "tasks": tasks,
        },
    )
    return manifest_path, cache_dir


class TestSWELiveManifestAndOCI(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cp-swe-test-"))
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", str(self.tmp)], check=False))

    def test_real_frozen_manifest_valid_post_2026_and_spoiler_free(self):
        doc, metas = sa.load_swe_manifest(sa.DEFAULT_MANIFEST_PATH, cutoff_created_at="2026-01-01")
        self.assertGreaterEqual(len(metas), 24)
        langs = {m.language for m in metas}
        self.assertTrue({"python", "typescript", "javascript", "go"} <= langs)
        for m in metas:
            self.assertGreaterEqual(m.created_at, "2026-01-01")
            self.assertLessEqual(m.compressed_bytes, sa.DEFAULT_MAX_COMPRESSED_BYTES)
            self.assertRegex(m.oci_manifest_digest, r"^sha256:[0-9a-f]{64}$")
            self.assertTrue(m.fail_to_pass and m.pass_to_pass)
        self.assertEqual(doc["total_candidates"], len(metas))

    def test_p0_1_unconditional_admission_gate_and_receipt_validation(self):
        # Reject pre-cutoff created_at, embedded spoiler, oversized image, unadmitted manifest.
        bad_date, _ = _write_synthetic_manifest_and_cache(self.tmp / "d1", created_at="2025-12-31T23:59:59Z")
        with self.assertRaises(ValueError):
            sa.load_swe_manifest(bad_date, cutoff_created_at="2026-01-01")

        spoiler, _ = _write_synthetic_manifest_and_cache(self.tmp / "d2", embed_spoiler=True)
        with self.assertRaises(ValueError):
            sa.load_swe_manifest(spoiler)

        huge, _ = _write_synthetic_manifest_and_cache(self.tmp / "d3", compressed_bytes=10 * 1024**3)
        with self.assertRaises(ValueError):
            sa.load_swe_manifest(huge)

        unadm, cache_u = _write_synthetic_manifest_and_cache(self.tmp / "d4", admitted=False)
        with self.assertRaises(ValueError):
            sa.load_swe_manifest(unadm, require_admitted=True)

        # Admitted=True WITHOUT valid negative+positive receipt MUST fail closed.
        bad_rec_manifest, _ = _write_synthetic_manifest_and_cache(
            self.tmp / "d5", admitted=True, admission_receipt={"resolved_dataset_revision": DATASET_REV}
        )
        with self.assertRaises(ValueError):
            sa.load_swe_manifest(bad_rec_manifest, require_admitted=True)

        # P0 #1: Reject 9,999s control receipt, mismatched task_id, verifier_image, tests_sha256, and digests.
        adm, _ = _write_synthetic_manifest_and_cache(self.tmp / "d6", admitted=True)
        base_adm = json.loads(adm.read_text(encoding="utf-8"))
        for label, mutate in (
            ("9999s_neg", lambda r: r["admission_receipt"]["negative_control"].update({"elapsed_ms": 9_999_000, "elapsed_s": 9999.0})),
            ("9999s_pos", lambda r: r["admission_receipt"]["positive_control"].update({"elapsed_ms": 9_999_000, "elapsed_s": 9999.0})),
            ("wrong_task_id", lambda r: r["admission_receipt"].__setitem__("task_id", "other__repo-999")),
            ("wrong_verifier_img", lambda r: r["admission_receipt"].__setitem__("verifier_image", WRONG_IMG_ID)),
            ("empty_tests_sha", lambda r: r["admission_receipt"].__setitem__("tests_sha256", "")),
            ("wrong_prompt_sha", lambda r: r["admission_receipt"].__setitem__("prompt_sha256", "0" * 64)),
            ("wrong_oci_digest", lambda r: r["admission_receipt"].__setitem__("oci_manifest_digest", "sha256:" + "9" * 64)),
            ("wrong_cfg_digest", lambda r: r["admission_receipt"].__setitem__("verified_config_digest", WRONG_IMG_ID)),
        ):
            mut_doc = json.loads(json.dumps(base_adm))
            mutate(mut_doc["tasks"][0])
            mut_path = self.tmp / f"mut_{label}.json"
            pilot.save_json(mut_path, mut_doc)
            with self.assertRaises(ValueError, msg=f"expected rejection for {label}"):
                sa.load_swe_manifest(mut_path, require_admitted=True)

        # Valid admitted manifest loads cleanly.
        _, metas = sa.load_swe_manifest(adm, require_admitted=True)
        self.assertEqual(len(metas), 1)
        self.assertEqual(metas[0].verified_image_id, LOADED_IMG_ID)
        self.assertEqual(metas[0].verified_config_digest, LOADED_IMG_ID)

        # Paid `pilot.supervise` for `--suite swe-live` MUST reject unadmitted manifest even WITHOUT --require-admitted.
        bins = self.tmp / "bins"
        bins.mkdir()
        for name in ("rw", "codex", "codex-code-mode-host", "rg", "rw-guest-helper"):
            (bins / name).write_bytes(b"bin")
        args = pilot.parse_args([
            "--suite", "swe-live",
            "--swe-manifest", str(unadm),
            "--cache-dir", str(cache_u),
            "--out", str(self.tmp / "paid_out"),
            "--rw-bin", str(bins / "rw"),
            "--codex-bin", str(bins / "codex"),
            "--rg-bin", str(bins / "rg"),
        ])
        self.assertFalse(args.require_admitted)  # Flag omitted by caller
        with patch.object(pilot, "disk_guard", return_value=None):
            with self.assertRaises(ValueError):
                pilot.supervise(args)

    def test_p1_9_dataset_revision_provenance_and_cache_integrity(self):
        manifest_path, cache_dir = _write_synthetic_manifest_and_cache(self.tmp / "m1")
        _, metas = sa.load_swe_manifest(manifest_path)
        payload = sa.materialize_row_payload(metas[0], cache_dir, offline=True)
        self.assertEqual(payload.dataset_revision, DATASET_REV)

        # Tampered cache revision MUST fail closed.
        bad_rev_manifest, bad_rev_cache = _write_synthetic_manifest_and_cache(
            self.tmp / "m2", cache_revision="0" * 40
        )
        _, metas2 = sa.load_swe_manifest(bad_rev_manifest)
        with self.assertRaises(ValueError):
            sa.materialize_row_payload(metas2[0], bad_rev_cache, offline=True)

        # Online HF fetch MUST pass `&revision=...` and reject mismatched `x-revision` header.
        fresh_cache = self.tmp / "m3_cache"
        row_data = json.loads((cache_dir / "rows" / f"{metas[0].instance_id}.json").read_text())
        hf_body = json.dumps({
            "rows": [{
                "row": {
                    "instance_id": row_data["instance_id"],
                    "base_commit": row_data["base_commit"],
                    "problem_statement": row_data["problem_statement"],
                    "patch": row_data["gold_patch"],
                    "test_patch": row_data["test_patch"],
                }
            }]
        }).encode("utf-8")

        captured_urls: list[str] = []

        class FakeResp:
            def __init__(self, rev_hdr: str):
                self.headers = {"x-revision": rev_hdr}
            def read(self): return hf_body
            def __enter__(self): return self
            def __exit__(self, *a): return False

        class FakeOpener:
            def __init__(self, rev_hdr: str): self.rev_hdr = rev_hdr
            def open(self, req, timeout=30):
                captured_urls.append(req.full_url)
                return FakeResp(self.rev_hdr)

        # Mismatched x-revision header -> rejected & NOT cached.
        with patch.object(sa, "build_proxy_opener", return_value=FakeOpener("9" * 40)):
            with self.assertRaises(ValueError):
                sa.materialize_row_payload(metas[0], fresh_cache, offline=False)
        self.assertFalse((fresh_cache / "rows" / f"{metas[0].instance_id}.json").exists())
        self.assertIn(f"revision={DATASET_REV}", captured_urls[-1])

        # Matching x-revision header -> accepted & cached with dataset_revision.
        with patch.object(sa, "build_proxy_opener", return_value=FakeOpener(DATASET_REV)):
            loaded = sa.materialize_row_payload(metas[0], fresh_cache, offline=False)
        self.assertEqual(loaded.dataset_revision, DATASET_REV)

    def test_p0_5_p1_10_p1_11_oci_identity_disk_cap_and_cleanup(self):
        # Parse refs & cross-host redirect strips Authorization.
        reg, repo, tag, tok = sa.parse_image_ref("starryzhang/sweb.eval.x86_64.foo_1776_bar-1")
        self.assertEqual((reg, repo, tag), ("registry-1.docker.io", "starryzhang/sweb.eval.x86_64.foo_1776_bar-1", "latest"))
        self.assertIn("auth.docker.io/token", tok)
        reg2, repo2, tag2, tok2 = sa.parse_image_ref("ghcr.io/scaleapi/swe-bench_pro-v2:inst-1")
        self.assertEqual((reg2, repo2, tag2), ("ghcr.io", "scaleapi/swe-bench_pro-v2", "inst-1"))
        self.assertIn("ghcr.io/token", tok2)
        handler = sa._StripAuthRedirectHandler()
        orig = urllib.request.Request("https://registry-1.docker.io/v2/r/blobs/sha256:a", headers={"Authorization": "Bearer s"})
        redir = handler.redirect_request(orig, None, 307, "Temp", {}, "https://cdn.example/blob")
        self.assertIsNotNone(redir)
        self.assertIsNone(redir.get_header("Authorization"))

        # P1 #10: Streaming byte cap aborts overflow and rejects truncated streams.
        out_buf = io.BytesIO()
        with self.assertRaises(ValueError):
            sa._stream_to_file_bounded(io.BytesIO(b"x" * 2048), out_buf, max_bytes=1024, expected_size=1024)
        self.assertLessEqual(len(out_buf.getvalue()), 1024)
        with self.assertRaises(ValueError):
            sa._stream_to_file_bounded(io.BytesIO(b"x" * 100), io.BytesIO(), max_bytes=1024, expected_size=500)

        # P0 #5 + P1 #10 + P1 #11: pull_and_load binds strictly to manifest.config.digest, refuses arbitrary
        # local tag, checks 4x disk headroom, cleans up on mismatch, and verifies release_image reclamation.
        loader = sa.OciRegistryLoader(proxy="")
        cfg_bytes = json.dumps({"architecture": "amd64", "os": "linux"}).encode("utf-8")
        cfg_digest = "sha256:" + hashlib.sha256(cfg_bytes).hexdigest()
        layer_bytes = b"layer-content"
        layer_digest = "sha256:" + hashlib.sha256(layer_bytes).hexdigest()
        manifest_obj = {
            "schemaVersion": 2,
            "mediaType": "application/vnd.docker.distribution.manifest.v2+json",
            "config": {"digest": cfg_digest, "size": len(cfg_bytes)},
            "layers": [{"digest": layer_digest, "size": len(layer_bytes)}],
        }
        manifest_bytes = json.dumps(manifest_obj).encode("utf-8")
        manifest_digest = "sha256:" + hashlib.sha256(manifest_bytes).hexdigest()

        class MockResp:
            def __init__(self, data: bytes, dig: str = ""):
                self._buf = io.BytesIO(data)
                self.headers = {"Docker-Content-Digest": dig} if dig else {}
            def read(self, n=-1): return self._buf.read(n)
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def mock_open(req, timeout=30):
            url = req.full_url
            if "auth.docker.io/token" in url:
                return MockResp(json.dumps({"token": "tok"}).encode())
            if url.endswith(manifest_digest):
                return MockResp(manifest_bytes, manifest_digest)
            if url.endswith(cfg_digest):
                return MockResp(cfg_bytes, cfg_digest)
            if url.endswith(layer_digest):
                return MockResp(layer_bytes, layer_digest)
            raise AssertionError(f"unexpected URL {url}")

        # 1) P0 #5 + P1 #11: Arbitrary local tag MUST NOT be reused; post-load Id != cfg_digest MUST fail &
        #    cleanup ONLY the harness-owned tag (NEVER pass raw image ID to `docker image rm`!).
        rm_calls: list[tuple[str, ...]] = []

        def fake_run_cmd(*cmd, **kw):
            if cmd[:3] == ("docker", "image", "rm"):
                rm_calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

        with (
            patch.object(loader.opener, "open", side_effect=mock_open),
            patch.object(loader, "inspect_local_image", side_effect=[WRONG_IMG_ID, WRONG_IMG_ID, None]),
            patch.object(shutil, "disk_usage", return_value=shutil._ntuple_diskusage(100 * 2**30, 50 * 2**30, 50 * 2**30)),
            patch.object(subprocess, "run", return_value=subprocess.CompletedProcess(["docker", "load"], 0, b"", b"")),
            patch.object(pilot, "run_cmd", side_effect=fake_run_cmd),
        ):
            with self.assertRaises(ValueError):
                loader.pull_and_load(
                    "org/repo:latest",
                    expected_manifest_digest=manifest_digest,
                    expected_config_digest=cfg_digest,
                )
        # Cleanup removed ONLY harness-owned tag, NEVER raw image ID and NEVER `-f <image_id>`.
        self.assertTrue(len(rm_calls) >= 1)
        self.assertTrue(all(c[-1].startswith(sa.HARNESS_TAG_PREFIX) for c in rm_calls))
        self.assertFalse(any(WRONG_IMG_ID in c or cfg_digest in c for c in rm_calls))

        # 1b) P0 #5: No unvalidated cache fast-path! Even if local tag matches a stale expected_config_digest,
        #     pull_and_load MUST verify oci_manifest_digest -> manifest.config.digest first and reject mismatch!
        with (
            patch.object(loader.opener, "open", side_effect=mock_open),
            patch.object(loader, "inspect_local_image", return_value=WRONG_IMG_ID),
        ):
            with self.assertRaises(ValueError):
                loader.pull_and_load(
                    "org/repo:latest",
                    expected_manifest_digest=manifest_digest,
                    expected_config_digest=WRONG_IMG_ID,
                )

        # 2) P1 #10: Additive disk headroom (`MIN_FREE_DISK_BYTES + 4 * compressed_bytes`).
        #    For 2 GiB compressed image, requires 12 + 8 = 20 GiB free; 18 GiB free MUST FAIL!
        big_manifest = {
            **manifest_obj,
            "layers": [{"digest": layer_digest, "size": 2 * 2**30}],
        }
        big_m_bytes = json.dumps(big_manifest).encode("utf-8")
        big_m_digest = "sha256:" + hashlib.sha256(big_m_bytes).hexdigest()

        def mock_open_big(req, timeout=30):
            if "auth.docker.io/token" in req.full_url:
                return MockResp(json.dumps({"token": "tok"}).encode())
            return MockResp(big_m_bytes, big_m_digest)

        with (
            patch.object(loader, "disk_reclaim_wait_s", 0.0, create=True),
            patch.object(loader.opener, "open", side_effect=mock_open_big),
            patch.object(loader, "inspect_local_image", return_value=None),
            patch.object(shutil, "disk_usage", return_value=shutil._ntuple_diskusage(100 * 2**30, 82 * 2**30, 18 * 2**30)),
        ):
            with self.assertRaises(ValueError):
                loader.pull_and_load("org/repo:latest", expected_manifest_digest=big_m_digest)

        # 3) P1 #11: release_image refuses non-harness tag, NEVER passes raw image ID or `-f`, and verifies removal.
        with self.assertRaises(ValueError):
            loader.release_image("ubuntu:22.04")
        rel_cmds: list[tuple[str, ...]] = []

        def fake_rel_cmd(*cmd, **kw):
            rel_cmds.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        with (
            patch.object(pilot, "run_cmd", side_effect=fake_rel_cmd),
            patch.object(loader, "inspect_local_image", return_value=None),
        ):
            loader.release_image(f"{sa.HARNESS_TAG_PREFIX}abc:latest")
        self.assertEqual(rel_cmds, [("docker", "image", "rm", f"{sa.HARNESS_TAG_PREFIX}abc:latest")])
        with (
            patch.object(pilot, "run_cmd", return_value=subprocess.CompletedProcess(["docker"], 0, b"", b"")),
            patch.object(loader, "inspect_local_image", return_value=cfg_digest),
        ):
            with self.assertRaises(RuntimeError):
                loader.release_image(f"{sa.HARNESS_TAG_PREFIX}abc:latest")


class TestSWELiveParsersAndGrading(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cp-swe-grade-"))
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", str(self.tmp)], check=False))

    def test_p0_2_and_p0_3_crash_truncation_exact_id_and_ambiguity(self):
        # 1) Pytest: valid with footer passes; missing footer fails; SIGKILL (137) / SIGSEGV (139) / timeout (124) / -9 fail!
        py_ok = "PASSED tests/test_a.py::test_fix\nPASSED tests/test_a.py::test_keep\n=== 2 passed in 0.12s ===\n"
        rep_ok = sa.parse_swe_test_log_strict("pytest_ra", py_ok)
        self.assertTrue(rep_ok.complete)
        self.assertEqual(sa.evaluate_swe_report(rep_ok, ["tests/test_a.py::test_fix"], ["tests/test_a.py::test_keep"]).result.reward, 1)

        for crash_rc in (-9, 124, 126, 127, 137, 139):
            out = sa.evaluate_swe_report(rep_ok, ["tests/test_a.py::test_fix"], ["tests/test_a.py::test_keep"], exit_code=crash_rc)
            self.assertEqual(out.result.reward, 0)
            self.assertTrue(out.result.detail.startswith("abnormal_verifier_exit:"))

        # P0 #2: Strict exit_code == 0 required for reward = 1 (reject 1, 2, 125!).
        for nonzero_rc in (1, 2, 125):
            out_nz = sa.evaluate_swe_report(rep_ok, ["tests/test_a.py::test_fix"], ["tests/test_a.py::test_keep"], exit_code=nonzero_rc)
            self.assertEqual(out_nz.result.reward, 0)
            self.assertEqual(out_nz.result.detail, f"nonzero_verifier_exit:{nonzero_rc}")

        # Missing completion footer (crash/truncation mid-run) MUST be rejected even with exit_code=0.
        py_trunc = "PASSED tests/test_a.py::test_fix\nPASSED tests/test_a.py::test_keep\n"
        rep_trunc = sa.parse_swe_test_log_strict("pytest_ra", py_trunc)
        self.assertFalse(rep_trunc.complete)
        self.assertEqual(
            sa.evaluate_swe_report(rep_trunc, ["tests/test_a.py::test_fix"], ["tests/test_a.py::test_keep"]).result.reward,
            0,
        )

        # P0 #3: Zero fuzzy suffix matching — `tests/test_a.py::test_fix` MUST NOT satisfy bare `test_fix`.
        self.assertEqual(
            sa.evaluate_swe_report(rep_ok, ["test_fix"], ["tests/test_a.py::test_keep"]).result.reward,
            0,
        )

        # 2) Go JSON: requires package completion event; enforces injective execution UID matching!
        go_clean = "\n".join([
            json.dumps({"Action": "start", "Package": "pkg/foo"}),
            json.dumps({"Action": "pass", "Package": "pkg/foo", "Test": "TestFix"}),
            json.dumps({"Action": "pass", "Package": "pkg/foo", "Test": "TestKeep"}),
            json.dumps({"Action": "pass", "Package": "pkg/foo", "Elapsed": 0.1}),
        ])
        grep_clean = sa.parse_swe_test_log_strict("go_test_json", go_clean)
        self.assertTrue(grep_clean.complete)
        self.assertEqual(sa.evaluate_swe_report(grep_clean, ["pkg/foo/TestFix"], ["pkg/foo.TestKeep"]).result.reward, 1)
        # P0 #3: ONE executed Go test (`pkg/foo::TestFix#1`) MUST NEVER satisfy BOTH `TestFix` and `pkg/foo/TestFix`!
        dup_uid_out = sa.evaluate_swe_report(grep_clean, ["TestFix"], ["pkg/foo/TestFix"])
        self.assertEqual(dup_uid_out.result.reward, 0)
        self.assertEqual(dup_uid_out.result.detail, "duplicate_execution_match:pkg/foo/TestFix")

        go_amb = "\n".join([
            go_clean,
            json.dumps({"Action": "start", "Package": "pkg/bad"}),
            json.dumps({"Action": "fail", "Package": "pkg/bad", "Test": "TestShared"}),
            json.dumps({"Action": "fail", "Package": "pkg/bad", "Elapsed": 0.1}),
            json.dumps({"Action": "start", "Package": "pkg/good"}),
            json.dumps({"Action": "pass", "Package": "pkg/good", "Test": "TestShared"}),
            json.dumps({"Action": "pass", "Package": "pkg/good", "Elapsed": 0.1}),
        ])
        grep = sa.parse_swe_test_log_strict("go_test_json", go_amb)
        self.assertIn("TestShared", grep.ambiguous_keys)
        amb_out = sa.evaluate_swe_report(grep, ["TestShared"], ["pkg/foo/TestKeep"])
        self.assertEqual(amb_out.result.reward, 0)
        self.assertEqual(amb_out.result.detail, "ambiguous_test_id:TestShared")
        # P0 #2: Failing package summary prevents reward=1 even if exit_code=0.
        self.assertEqual(
            sa.evaluate_swe_report(grep, ["pkg/foo/TestFix"], ["pkg/foo.TestKeep"]).result.detail,
            "inconsistent_report_summary:summary_pkg_failed",
        )
        # Incomplete Go package (started but never finished -> crashed mid-package) MUST fail!
        go_inc = "\n".join([
            json.dumps({"Action": "start", "Package": "pkg/foo"}),
            json.dumps({"Action": "pass", "Package": "pkg/foo", "Test": "TestFix"}),
        ])
        self.assertFalse(sa.parse_swe_test_log_strict("go_test_json", go_inc).complete)

        # 3) Vitest / Jest JSON: requires schema summary + consistency (reject success=False, numTotalTests=0,
        #    numFailedTests>0, numPassedTests < len(required)), and detects duplicate titles!
        vj_ok = json.dumps({
            "success": True,
            "numTotalTests": 2,
            "numPassedTests": 2,
            "numFailedTests": 0,
            "testResults": [{
                "name": "/testbed/packages/a/foo.test.ts",
                "assertionResults": [
                    {"ancestorTitles": ["GroupA"], "fullName": "GroupA fixes", "title": "dup", "status": "passed"},
                    {"ancestorTitles": ["GroupB"], "fullName": "GroupB keeps", "title": "dup", "status": "passed"},
                ],
            }],
        })
        vrep = sa.parse_swe_test_log_strict("vitest_json", vj_ok)
        self.assertTrue(vrep.complete)
        self.assertEqual(
            sa.evaluate_swe_report(
                vrep,
                ["/testbed/packages/a/foo.test.ts :: GroupA :: dup"],
                ["packages/a/foo.test.ts::GroupB > dup"],
            ).result.reward,
            1,
        )
        # P0 #2 contradictory summary probes:
        for bad_hdr, expected_prefix in (
            ({"success": False, "numTotalTests": 2, "numPassedTests": 2, "numFailedTests": 0}, "inconsistent_report_summary:summary_success_false"),
            ({"success": True, "numTotalTests": 0, "numPassedTests": 2, "numFailedTests": 0}, "inconsistent_report_summary:summary_zero_total_tests"),
            ({"success": True, "numTotalTests": 2, "numPassedTests": 2, "numFailedTests": 1}, "inconsistent_report_summary:summary_has_failed_tests"),
            ({"success": True, "numTotalTests": 2, "numPassedTests": 1, "numFailedTests": 0}, "inconsistent_passed_count:1<2"),
        ):
            bad_vj = json.dumps({
                **bad_hdr,
                "testResults": [{
                    "name": "/testbed/packages/a/foo.test.ts",
                    "assertionResults": [
                        {"ancestorTitles": ["GroupA"], "fullName": "GroupA fixes", "title": "fixes", "status": "passed"},
                        {"ancestorTitles": ["GroupB"], "fullName": "GroupB keeps", "title": "keeps", "status": "passed"},
                    ],
                }],
            })
            bad_vrep = sa.parse_swe_test_log_strict("vitest_json", bad_vj)
            res_bad = sa.evaluate_swe_report(bad_vrep, ["GroupA fixes"], ["GroupB keeps"])
            self.assertEqual(res_bad.result.reward, 0)
            self.assertEqual(res_bad.result.detail, expected_prefix)
        # Ambiguous bare title "dup" mapped to 2 assertions MUST fail closed!
        self.assertIn("dup", vrep.ambiguous_keys)
        self.assertEqual(sa.evaluate_swe_report(vrep, ["dup"], ["GroupB keeps"]).result.detail, "ambiguous_test_id:dup")
        # Missing summary fields -> incomplete!
        self.assertFalse(sa.parse_swe_test_log_strict("vitest_json", '{"testResults":[]}').complete)

        # 4) Mocha JSON requires `stats` with `tests` and `end`/`passes`.
        m_ok = json.dumps({
            "stats": {"tests": 2, "passes": 2, "failures": 0, "end": "2026-03-01T00:00:00Z"},
            "passes": [{"fullTitle": "a fixes", "title": "fixes"}, {"fullTitle": "a keeps", "title": "keeps"}],
            "failures": [],
            "pending": [],
        })
        self.assertTrue(sa.parse_swe_test_log_strict("mocha_json", m_ok).complete)
        self.assertFalse(sa.parse_swe_test_log_strict("mocha_json", '{"passes":[],"failures":[],"pending":[]}').complete)

        # 5) Cargo test requires `test result:` footer.
        c_ok = "test mod::test_fix ... ok\ntest mod::test_keep ... ok\ntest result: ok. 2 passed; 0 failed;\n"
        self.assertTrue(sa.parse_swe_test_log_strict("cargo_test", c_ok).complete)
        self.assertFalse(sa.parse_swe_test_log_strict("cargo_test", "test mod::test_fix ... ok\n").complete)

    def test_p1_6_p1_7_p1_8_literal_protection_report_provenance_and_contamination(self):
        # Test literal bracket filename in test_patch + report_path protection + stale report clearing.
        bracket_test_patch = (
            "diff --git a/src/f[1].ts b/src/f[1].ts\n"
            "--- a/src/f[1].ts\n+++ b/src/f[1].ts\n@@ -1 +1 @@\n-a\n+b\n"
        )
        manifest_path, cache_dir = _write_synthetic_manifest_and_cache(
            self.tmp / "prov",
            language="typescript",
            log_parser_kind="vitest_json",
            admitted=True,
            test_patch_override=bracket_test_patch,
            test_cmds=["mkdir -p reports; npx vitest run --reporter=json > reports/vitest-results.json"],
            print_cmds=["cat reports/vitest-results.json"],
        )
        adapter = sa.SWELiveAdapter(manifest_path, cache_dir, require_admitted=True, offline=True)
        task = adapter.load_tasks()[0]

        # Literal protected paths include both `src/f[1].ts` AND `reports/vitest-results.json`.
        self.assertIn("src/f[1].ts", task.protected_literal_paths)
        self.assertIn("reports/vitest-results.json", task.protected_literal_paths)

        # Eval shell MUST fail-closed delete stale report BEFORE test_cmds (`|| exit 97`),
        # verify fresh creation AFTER test_cmds (`|| exit 98`), and wrap print_cmds without `|| true`.
        shell_cmd = sa._build_swe_eval_shell(adapter.get_meta(task.id))
        self.assertIn("rm -f -- reports/vitest-results.json || exit 97; [ ! -e reports/vitest-results.json ] || exit 97", shell_cmd)
        self.assertIn("[ -f reports/vitest-results.json ] || exit 98", shell_cmd)
        self.assertIn(sa.PRINT_START_MARKER, shell_cmd)
        self.assertNotIn("|| true", shell_cmd)

        # Patch touching `src/f[1].ts` OR `reports/vitest-results.json` is rejected pre-apply!
        for bad_path in ("src/f[1].ts", "reports/vitest-results.json"):
            bad_p = f"diff --git a/{bad_path} b/{bad_path}\n--- a/{bad_path}\n+++ b/{bad_path}\n@@ -1 +1 @@\n-a\n+b\n".encode()
            art = pilot.PatchArtifact(bad_p, broker.digest(bad_p), BASE_COMMIT, BASE_TREE)
            with patch.object(pilot, "open_grade_session") as mock_open:
                rec = adapter.grade_patch_in_fresh_container(task, art, self.tmp / f"bad_{bad_path.replace('/', '_')}")
                mock_open.assert_not_called()
            self.assertEqual(rec["detail"], "protected_path_violation")

        # P0 #5 defense-in-depth: grade rejects task whose image != verified_image_id when require_admitted=True.
        bad_img_task = pilot.TaskSpec(
            id=task.id, benchmark=task.benchmark, language=task.language, prompt=task.prompt,
            prompt_sha256=task.prompt_sha256, image=WRONG_IMG_ID, workdir=task.workdir,
            protected_literal_paths=task.protected_literal_paths,
        )
        good_p = b"diff --git a/src/f1.ts b/src/f1.ts\n--- a/src/f1.ts\n+++ b/src/f1.ts\n@@ -1 +1 @@\n-x\n+y\n"
        good_art = pilot.PatchArtifact(good_p, broker.digest(good_p), BASE_COMMIT, BASE_TREE)
        with self.assertRaises(ValueError):
            adapter.grade_patch_in_fresh_container(bad_img_task, good_art, self.tmp / "wrong_img")

        # P1 #7: Spoofed JSON before PRINT_START_MARKER + non-zero print_rc MUST fail closed!
        spoof_stdout = (
            json.dumps({
                "success": True, "numTotalTests": 2,
                "testResults": [{"assertionResults": [
                    {"fullName": "tests/test_app.py::test_fix", "title": "tests/test_app.py::test_fix", "status": "passed"},
                    {"fullName": "tests/test_app.py::test_existing", "title": "tests/test_app.py::test_existing", "status": "passed"},
                ]}],
            })
            + f"\n{sa.PRINT_START_MARKER}\n\n__RW_PRINT_END_RC=1__\n"
        ).encode("utf-8")

        class FakePrintFailSession:
            cid = "5" * 64
            workdir = "/testbed"
            def copy_in(self, *a, **kw): pass
            def exec(self, argv, *, cwd=None, stdin=b"", timeout_s=300, scrub_env=True, check=True):
                if list(argv)[:1] == ["git"] and "status" in argv:
                    return subprocess.CompletedProcess(argv, 0, stdout=b" M src/f1.ts\n", stderr=b"")
                if list(argv)[:2] == ["/bin/sh", "-lc"]:
                    return subprocess.CompletedProcess(argv, 125, stdout=spoof_stdout, stderr=b"")
                return subprocess.CompletedProcess(argv, 0, stdout=b"", stderr=b"")

        @contextlib.contextmanager
        def fake_open_grade(t, p): yield FakePrintFailSession()

        with patch.object(pilot, "open_grade_session", side_effect=fake_open_grade):
            rec_pf = adapter.grade_patch_in_fresh_container(task, good_art, self.tmp / "print_fail")
        self.assertEqual(rec_pf["reward"], 0)
        self.assertEqual(rec_pf["detail"], "print_cmd_failed:1")

        # P1 #7: Failed stale-report deletion (rc=97) and missing fresh report (rc=98) MUST fail closed!
        for special_rc, expected_detail in ((97, "stale_report_cleanup_failed"), (98, "report_not_created")):
            class FakeSpecialRcSession(FakePrintFailSession):
                rc = special_rc
                def exec(self, argv, *, cwd=None, stdin=b"", timeout_s=300, scrub_env=True, check=True):
                    if list(argv)[:2] == ["/bin/sh", "-lc"]:
                        return subprocess.CompletedProcess(argv, self.rc, stdout=b"", stderr=b"")
                    return super().exec(argv, cwd=cwd, stdin=stdin, timeout_s=timeout_s, scrub_env=scrub_env, check=check)

            @contextlib.contextmanager
            def fake_open_rc(t, p, cls=FakeSpecialRcSession): yield cls()

            with patch.object(pilot, "open_grade_session", side_effect=fake_open_rc):
                rec_sp = adapter.grade_patch_in_fresh_container(task, good_art, self.tmp / f"rc_{special_rc}")
            self.assertEqual(rec_sp["reward"], 0)
            self.assertEqual(rec_sp["detail"], expected_detail)

        # P1 #6 post-apply check: catches protected file modified by apply even if pre-apply was bypassed.
        class FakePostApplyViolationSession:
            cid = "6" * 64
            workdir = "/testbed"
            def copy_in(self, *a, **kw): pass
            def exec(self, argv, *, cwd=None, stdin=b"", timeout_s=300, scrub_env=True, check=True):
                if list(argv)[:1] == ["git"] and "status" in argv:
                    return subprocess.CompletedProcess(argv, 0, stdout=b" M src/f[1].ts\n", stderr=b"")
                return subprocess.CompletedProcess(argv, 0, stdout=b"", stderr=b"")

        @contextlib.contextmanager
        def fake_open_post(t, p): yield FakePostApplyViolationSession()

        with patch.object(pilot, "open_grade_session", side_effect=fake_open_post):
            rec_post = adapter.grade_patch_in_fresh_container(task, good_art, self.tmp / "post_viol")
        self.assertEqual(rec_post["reward"], 0)
        self.assertEqual(rec_post["detail"], "post_apply_protected_violation")

        # P1 #8: prepare_workspace redirects git clean stdout & strips nested .git + reflogs;
        # audit_workspace_contamination flags future commits, tags, remotes, reflogs, nested .git.
        prep_cmds: list[str] = []

        class FakePrepSession:
            cid = "7" * 64
            workdir = "/testbed"
            def copy_in(self, *a, **kw): pass
            def exec(self, argv, *, cwd=None, stdin=b"", timeout_s=300, scrub_env=True, check=True):
                cmd_s = " ".join(argv)
                prep_cmds.append(cmd_s)
                if "COMMITS=" in cmd_s:
                    return subprocess.CompletedProcess(
                        argv, 0,
                        stdout=(
                            b"COMMITS=2\nTAGS=1\nREMOTES=1\nBRANCHES=2\nREFLOGS=1\n"
                            b"NESTED_GIT=1\nWORKSPACE_LEAKS=1\nEXTERNAL_LEAKS=1\n"
                        ),
                        stderr=b"",
                    )
                return subprocess.CompletedProcess(argv, 0, stdout=f"{BASE_COMMIT}\n{BASE_TREE}\n".encode(), stderr=b"")

        state = adapter.prepare_workspace(task, FakePrepSession())
        self.assertEqual(state.base_tree, BASE_TREE)
        self.assertIn('git -c safe.directory="*" clean -fd >/dev/null 2>&1;', prep_cmds[0])
        self.assertIn("find . -mindepth 2 -name .git -exec rm -rf {} +", prep_cmds[0])
        self.assertIn("rm -rf .git/logs", prep_cmds[0])
        issues = sa.audit_workspace_contamination(FakePrepSession(), "/testbed")
        self.assertEqual(len(issues), 8)
        self.assertIn("workspace_leaks=1", issues)
        self.assertIn("external_leaks=1", issues)
        # Verify contamination scan actually inspects ignored/untracked files + /tmp + /root for *.patch/solution/gold.
        audit_cmd_str = [c for c in prep_cmds if "WORKSPACE_LEAKS=" in c][0]
        for token in ("*.patch", "*.diff", "*solution*", "*gold*", "*test_patch*", "/tmp", "/root"):
            self.assertIn(token, audit_cmd_str)

    def test_p0_4_and_p1_12_admit_gold_smoke_negative_control_preflight_and_cleanup(self):
        # 6 synthetic tasks:
        # 0: valid (preflight ok, contam ok, empty fails F2P & preserves P2P, gold passes exit 0) -> ADMITTED
        # 1: empty patch fails test_patch_apply_failed -> REJECTED
        # 2: empty patch has 0 tests executed -> REJECTED
        # 3: empty patch crashes (exit_code=137) -> REJECTED
        # 4: empty patch breaks P2P (p2p_failed_count=1) -> REJECTED
        # 5: empty patch passes (reward=1) -> REJECTED
        # 6: gold patch passes F2P/P2P but exits non-zero (exit_code=1) -> REJECTED
        # 7: gold patch passes replay 0 but fails replay 1 (flaky suite) -> REJECTED
        # 8: gold patch passes both replays with mismatched tests_executed -> REJECTED
        manifest_path, cache_dir = _write_synthetic_manifest_and_cache(self.tmp / "adm", extra_tasks=8)
        adapter = sa.SWELiveAdapter(manifest_path, cache_dir, require_admitted=False, offline=True)
        released: list[str] = []

        def fake_load(task):
            adapter._loaded_tags[task.id] = (f"{sa.HARNESS_TAG_PREFIX}{task.id}:latest", LOADED_IMG_ID)
            return pilot.TaskSpec(
                id=task.id, benchmark=task.benchmark, language=task.language, prompt=task.prompt,
                prompt_sha256=task.prompt_sha256, image=LOADED_IMG_ID, workdir=task.workdir,
                verify_cmd=task.verify_cmd, eval_cmd=task.eval_cmd,
                protected_test_globs=task.protected_test_globs,
                protected_literal_paths=task.protected_literal_paths,
                metadata=task.metadata,
            )

        def fake_release(tid):
            released.append(tid)
            adapter._loaded_tags.pop(tid, None)

        preflight_modes: list[int] = []
        preflight_cmds: list[str] = []

        class FakePreSession:
            cid = "8" * 64
            workdir = "/testbed"
            def copy_in(self, host_path, guest_path: str, *, contents_only: bool = False):
                preflight_modes.append(Path(host_path).stat().st_mode & 0o777)
            def exec(self, argv, *, cwd=None, stdin=b"", timeout_s=300, scrub_env=True, check=True):
                cmd_s = " ".join(argv)
                if ".rw_perm_probe" in cmd_s:
                    preflight_cmds.append(cmd_s)
                if "COMMITS=" in cmd_s:
                    return subprocess.CompletedProcess(
                        argv, 0,
                        stdout=(
                            b"COMMITS=1\nTAGS=0\nREMOTES=0\nBRANCHES=1\nREFLOGS=0\n"
                            b"NESTED_GIT=0\nWORKSPACE_LEAKS=0\nEXTERNAL_LEAKS=0\n"
                        ),
                        stderr=b"",
                    )
                if "rev-parse" in cmd_s:
                    return subprocess.CompletedProcess(argv, 0, stdout=f"{BASE_COMMIT}\n{BASE_TREE}\n".encode(), stderr=b"")
                return subprocess.CompletedProcess(argv, 0, stdout=b"", stderr=b"")

        @contextlib.contextmanager
        def fake_open_grade(t, p): yield FakePreSession()

        def fake_grade(task, artifact, out_dir, **kw):
            is_empty = not artifact.patch_bytes
            tid = task.id
            ridx = kw.get("replay_index", 0)
            if is_empty:
                if tid == "org__repo-100":
                    return {
                        "reward": 0, "exit_code": 1, "test_patch_applied": True, "report_complete": True,
                        "tests_executed": 2, "f2p_failed_count": 1, "f2p_explicit_failed_count": 1,
                        "p2p_failed_count": 0, "detail": "f2p_failed:1/1",
                    }
                if tid == "org__repo-101":
                    return {
                        "reward": 0, "exit_code": 1, "test_patch_applied": False, "report_complete": False,
                        "tests_executed": 0, "f2p_failed_count": 1, "f2p_explicit_failed_count": 0,
                        "p2p_failed_count": 1, "detail": "test_patch_apply_failed",
                    }
                if tid == "org__repo-102":
                    return {
                        "reward": 0, "exit_code": 0, "test_patch_applied": True, "report_complete": True,
                        "tests_executed": 0, "f2p_failed_count": 1, "f2p_explicit_failed_count": 0,
                        "p2p_failed_count": 1, "detail": "zero_tests_executed",
                    }
                if tid == "org__repo-103":
                    return {
                        "reward": 0, "exit_code": 137, "test_patch_applied": True, "report_complete": False,
                        "tests_executed": 0, "f2p_failed_count": 1, "f2p_explicit_failed_count": 0,
                        "p2p_failed_count": 1, "detail": "abnormal_verifier_exit:137",
                    }
                if tid == "org__repo-104":
                    return {
                        "reward": 0, "exit_code": 1, "test_patch_applied": True, "report_complete": True,
                        "tests_executed": 2, "f2p_failed_count": 1, "f2p_explicit_failed_count": 1,
                        "p2p_failed_count": 1, "detail": "f2p_failed:1/1",
                    }
                if tid == "org__repo-105":
                    return {
                        "reward": 1, "exit_code": 0, "test_patch_applied": True, "report_complete": True,
                        "tests_executed": 2, "f2p_failed_count": 0, "f2p_explicit_failed_count": 0,
                        "p2p_failed_count": 0, "detail": "ok",
                    }
                return {
                    "reward": 0, "exit_code": 1, "test_patch_applied": True, "report_complete": True,
                    "tests_executed": 2, "f2p_failed_count": 1, "f2p_explicit_failed_count": 1,
                    "p2p_failed_count": 0, "detail": "f2p_failed:1/1",
                }
            # Gold patch control (2 independent replays):
            if tid == "org__repo-106":
                return {
                    "reward": 1, "exit_code": 1, "test_patch_applied": True, "report_complete": True,
                    "tests_executed": 2, "f2p_failed_count": 0, "f2p_explicit_failed_count": 0,
                    "p2p_failed_count": 0, "detail": "ok",
                }
            if tid == "org__repo-107" and ridx == 1:
                return {
                    "reward": 0, "exit_code": 1, "test_patch_applied": True, "report_complete": True,
                    "tests_executed": 2, "f2p_failed_count": 0, "f2p_explicit_failed_count": 0,
                    "p2p_failed_count": 1, "detail": "p2p_failed:1/1",
                }
            if tid == "org__repo-108" and ridx == 1:
                return {
                    "reward": 1, "exit_code": 0, "test_patch_applied": True, "report_complete": True,
                    "tests_executed": 3, "f2p_failed_count": 0, "f2p_explicit_failed_count": 0,
                    "p2p_failed_count": 0, "detail": "ok",
                }
            return {
                "reward": 1, "exit_code": 0, "test_patch_applied": True, "report_complete": True,
                "tests_executed": 2, "f2p_failed_count": 0, "f2p_explicit_failed_count": 0,
                "p2p_failed_count": 0, "detail": "ok",
            }

        admitted_out = self.tmp / "admitted.json"
        old_umask = os.umask(0o077)
        try:
            with (
                patch.object(pilot, "disk_guard", return_value=None),
                patch.object(pilot, "open_grade_session", side_effect=fake_open_grade),
                patch.object(adapter, "ensure_task_image_loaded", side_effect=fake_load),
                patch.object(adapter, "release_task_image", side_effect=fake_release),
                patch.object(adapter, "grade_patch_in_fresh_container", side_effect=fake_grade),
            ):
                res = sa.admit_gold_smoke(adapter, out_dir=self.tmp / "adm_logs", admitted_out=admitted_out)
        finally:
            os.umask(old_umask)

        self.assertEqual(res["total_admitted"], 1)
        self.assertEqual(res["total_rejected"], 8)
        rej_map = {r["instance_id"]: r["reason"] for r in res["rejected"]}
        self.assertTrue(rej_map["org__repo-107"].startswith("gold_flaky_replay1_"))
        self.assertEqual(rej_map["org__repo-108"], "gold_replay_count_mismatch:2!=3")
        self.assertEqual([t["instance_id"] for t in res["tasks"]], ["org__repo-100"])
        self.assertEqual(len(released), 9)
        self.assertTrue(all(m == 0o644 for m in preflight_modes))
        # P1 #12: Verify preflight checks nested subdir + toolchain cache dirs (GOCACHE/npm_config_cache/HOME).
        self.assertTrue(len(preflight_cmds) >= 1)
        for token in (".rw_sub_probe", "GOCACHE", "npm_config_cache", "HOME"):
            self.assertIn(token, preflight_cmds[0])

        # The produced admitted manifest MUST pass strict `load_swe_manifest(..., require_admitted=True)`.
        admitted_doc, admitted_metas = sa.load_swe_manifest(admitted_out, require_admitted=True)
        self.assertEqual(admitted_doc["admission_format_version"], 2)
        self.assertEqual(len(admitted_metas), 1)
        self.assertEqual(admitted_metas[0].admission_receipt["admission_format_version"], 2)
        self.assertEqual(admitted_metas[0].admission_receipt["resolved_dataset_revision"], DATASET_REV)
        self.assertEqual(admitted_metas[0].admission_receipt["positive_control_replay"]["reward"], 1)
        self.assertEqual(admitted_metas[0].verified_config_digest, LOADED_IMG_ID)

        # P1 replay downgrade & timing probes on v2 admitted manifests:
        for mutate_name, mutator in (
            ("drop_replay", lambda d: d["tasks"][0]["admission_receipt"].pop("positive_control_replay")),
            ("null_replay", lambda d: d["tasks"][0]["admission_receipt"].__setitem__("positive_control_replay", None)),
            ("tamper_elapsed_s", lambda d: d["tasks"][0]["admission_receipt"]["positive_control_replay"].__setitem__("elapsed_s", 9999)),
            ("downgrade_receipt_v1", lambda d: d["tasks"][0]["admission_receipt"].__setitem__("admission_format_version", 1)),
        ):
            mut_doc = json.loads(admitted_out.read_text())
            mutator(mut_doc)
            mut_path = self.tmp / f"admitted_{mutate_name}.json"
            mut_path.write_text(json.dumps(mut_doc))
            with self.assertRaises(ValueError, msg=f"expected rejection for {mutate_name}"):
                sa.load_swe_manifest(mut_path, require_admitted=True)

        # P1 actual unique executed count on reward=1 (3 unique passing tests AND 4 executions with duplicate unrelated test c,c).
        rep2 = sa.parse_swe_test_log_strict(
            "pytest_ra",
            "PASSED tests/test_a.py::test_1\nPASSED tests/test_a.py::test_2\n=== 2 passed in 0.10s ===\n",
        )
        rep3 = sa.parse_swe_test_log_strict(
            "pytest_ra",
            "PASSED tests/test_a.py::test_1\nPASSED tests/test_a.py::test_2\nPASSED tests/test_a.py::test_3\n=== 3 passed in 0.10s ===\n",
        )
        rep4_dup = sa.parse_swe_test_log_strict(
            "pytest_ra",
            "PASSED tests/test_a.py::test_1\nPASSED tests/test_a.py::test_2\nPASSED tests/test_a.py::test_c\nPASSED tests/test_a.py::test_c\n=== 4 passed in 0.10s ===\n",
        )
        out2 = sa.evaluate_swe_results(rep2, ["tests/test_a.py::test_1"], ["tests/test_a.py::test_2"], exit_code=0)
        out3 = sa.evaluate_swe_results(rep3, ["tests/test_a.py::test_1"], ["tests/test_a.py::test_2"], exit_code=0)
        out4 = sa.evaluate_swe_results(rep4_dup, ["tests/test_a.py::test_1"], ["tests/test_a.py::test_2"], exit_code=0)
        self.assertEqual(out2.reward, 1)
        self.assertEqual(out3.reward, 1)
        self.assertEqual(out4.reward, 1)
        self.assertEqual(out2.tests_executed, 2)
        self.assertEqual(out3.tests_executed, 3)
        self.assertEqual(out4.tests_executed, 4)

        # Verify P1 #12: failing permissions preflight rejects task cleanly.
        class BadPermSession(FakePreSession):
            def exec(self, argv, *, cwd=None, stdin=b"", timeout_s=300, scrub_env=True, check=True):
                if ".rw_host_probe.txt" in " ".join(argv):
                    return subprocess.CompletedProcess(argv, 1, stdout=b"", stderr=b"Permission denied")
                return super().exec(argv, cwd=cwd, stdin=stdin, timeout_s=timeout_s, scrub_env=scrub_env, check=check)

        with self.assertRaises(ValueError):
            sa.run_permissions_preflight(BadPermSession(), "/testbed")

    def test_wave_by_wave_image_reclamation_and_cli_parsing(self):
        adm_args = pilot.parse_args(["--suite", "swe-live", "--admit-gold-smoke", "--out", str(self.tmp / "a")])
        self.assertTrue(adm_args.admit_gold_smoke)
        self.assertEqual(adm_args.languages, "python,typescript,javascript,go")

        manifest_path, cache_dir = _write_synthetic_manifest_and_cache(
            self.tmp / "waves", admitted=True, extra_tasks=1
        )
        adapter = sa.SWELiveAdapter(manifest_path, cache_dir, require_admitted=True, offline=True)
        tasks = adapter.load_tasks()
        order = pilot.build_schedule(tasks)
        events: list[tuple[str, str]] = []
        active_images: set[str] = set()
        peak_images = 0

        def fake_load(task):
            nonlocal peak_images
            events.append(("load", task.id))
            active_images.add(task.id)
            peak_images = max(peak_images, len(active_images))
            return task

        def fake_release(tid):
            events.append(("release", tid))
            active_images.discard(tid)

        def fake_run_cell(adp, task, cell, **kw):
            events.append(("run", f"{task.id}:{cell['arm']}"))
            return {"task_id": task.id, "arm": cell["arm"], "reward": 1}

        route = broker.Route("cliproxyapi", pilot.ENDPOINT_ID, {"Authorization": "Bearer k"})
        with (
            patch.object(pilot, "disk_guard", return_value=None),
            patch.object(adapter, "ensure_task_image_loaded", side_effect=fake_load),
            patch.object(adapter, "release_task_image", side_effect=fake_release),
            patch.object(pilot, "run_cell", side_effect=fake_run_cell),
        ):
            rows = pilot._run_swe_live_waves(
                adapter, tasks, order, concurrency=2, keep_images=False,
                solver_dir=self.tmp, guest_helper=self.tmp / "h", route=route,
                version="v1", profile=pilot.PROFILE, budget=12000, terminal_mode=False,
                out_dir=self.tmp,
            )

        self.assertEqual(len(rows), 4)
        self.assertEqual(peak_images, 1)
        self.assertEqual(active_images, set())
        self.assertLess(events.index(("release", "org__repo-100")), events.index(("load", "org__repo-101")))

    def test_final_review_probes_strict_counters_find_exit_and_partial_cleanup(self):
        # P0 #2: numTotalTests=1 with 2 required passes MUST fail closed; numPassedTests="1" MUST fail closed.
        for bad_payload in (
            {
                "success": True,
                "numTotalTests": 1,
                "numPassedTests": 2,
                "numFailedTests": 0,
                "testResults": [{
                    "name": "/testbed/a.test.ts",
                    "assertionResults": [
                        {"fullName": "t1", "title": "t1", "status": "passed"},
                        {"fullName": "t2", "title": "t2", "status": "passed"},
                    ],
                }],
            },
            {
                "success": True,
                "numTotalTests": 2,
                "numPassedTests": "2",
                "numFailedTests": 0,
                "testResults": [{
                    "name": "/testbed/a.test.ts",
                    "assertionResults": [
                        {"fullName": "t1", "title": "t1", "status": "passed"},
                        {"fullName": "t2", "title": "t2", "status": "passed"},
                    ],
                }],
            },
            {
                "success": True,
                "numTotalTests": 1,
                "numFailedTests": 0,
                "testResults": [{
                    "name": "/testbed/a.test.ts",
                    "assertionResults": [
                        {"fullName": "t1", "title": "t1", "status": "passed"},
                        {"fullName": "t2", "title": "t2", "status": "passed"},
                    ],
                }],
            },
        ):
            rep = sa.parse_swe_test_log_strict("vitest_json", json.dumps(bad_payload))
            out = sa.evaluate_swe_results(rep, ["t1"], ["t2"], exit_code=0)
            self.assertEqual(out.reward, 0, bad_payload)

        # P0 #3 diagnostic count: Go aliases must count unique executions (1, not 2).
        go_log = (
            '{"Action":"pass","Package":"example.com/pkg","Test":"TestFoo"}\n'
            '{"Action":"pass","Package":"example.com/pkg"}\n'
        )
        go_rep = sa.parse_swe_test_log_strict("go_test_json", go_log)
        go_out = sa.evaluate_swe_results(go_rep, ["example.com/pkg/TestFoo"], [], exit_code=0)
        self.assertEqual(go_out.reward, 1)
        self.assertEqual(go_out.tests_executed, 1)

        # P1 #8: Failed `find` inside contamination scan MUST NOT return [] (fail closed on rc != 0).
        class FailingFindSession:
            cid = "9" * 64
            workdir = "/testbed"
            def copy_in(self, *a, **kw): pass
            def exec(self, argv, *, cwd=None, stdin=b"", timeout_s=300, scrub_env=True, check=True):
                return subprocess.CompletedProcess(argv, 93, stdout=b"", stderr=b"find: permission denied")

        issues = sa.audit_workspace_contamination(FailingFindSession(), "/testbed")
        self.assertTrue(len(issues) >= 1 and issues[0].startswith("contamination_scan_failed:rc=93"), issues)

        # P1 #11: _cleanup_partial_image MUST reuse verified release_image and raise if removal fails.
        loader = sa.OciRegistryLoader(proxy="")
        owned = f"{sa.HARNESS_TAG_PREFIX}deadbeef:latest"
        with (
            patch.object(pilot, "run_cmd", return_value=subprocess.CompletedProcess(["docker"], 1, b"", b"busy")),
            patch.object(loader, "inspect_local_image", return_value=LOADED_IMG_ID),
        ):
            with self.assertRaises(RuntimeError):
                loader._cleanup_partial_image(owned)

    def test_containerd_rootfs_binding_and_mountpoint_exclude(self):
        # Containerd OCI store returns m_digest as Id and verifies RootFS.Layers == cfg.rootfs.diff_ids.
        self.assertFalse("/" in sa.HARNESS_TAG_PREFIX)
        loader = sa.OciRegistryLoader(proxy="")
        diff_id = "sha256:" + "d" * 64
        cfg_bytes = json.dumps({
            "architecture": "amd64",
            "os": "linux",
            "rootfs": {"type": "layers", "diff_ids": [diff_id]},
        }).encode("utf-8")
        cfg_digest = f"sha256:{hashlib.sha256(cfg_bytes).hexdigest()}"
        layer_bytes = b"layer"
        layer_digest = f"sha256:{hashlib.sha256(layer_bytes).hexdigest()}"
        manifest_bytes = json.dumps({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "config": {"digest": cfg_digest, "size": len(cfg_bytes)},
            "layers": [{"digest": layer_digest, "size": len(layer_bytes)}],
        }).encode("utf-8")
        manifest_digest = f"sha256:{hashlib.sha256(manifest_bytes).hexdigest()}"

        class _LocalResp:
            def __init__(self, data: bytes, headers: dict[str, str] | None = None):
                self._buf = io.BytesIO(data)
                self.headers = headers or {}
            def read(self, n: int = -1) -> bytes: return self._buf.read(n)
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def mock_open(req, timeout=30):
            url = req.full_url if isinstance(req, urllib.request.Request) else str(req)
            if "token" in url:
                return _LocalResp(json.dumps({"token": "tok"}).encode())
            if f"/manifests/{manifest_digest}" in url:
                return _LocalResp(manifest_bytes, {"Docker-Content-Digest": manifest_digest})
            if f"/blobs/{cfg_digest}" in url:
                return _LocalResp(cfg_bytes)
            if f"/blobs/{layer_digest}" in url:
                return _LocalResp(layer_bytes)
            raise AssertionError(f"unexpected URL {url}")

        with (
            patch.object(loader.opener, "open", side_effect=mock_open),
            patch.object(loader, "inspect_local_image", side_effect=[None, manifest_digest]),
            patch.object(loader, "inspect_local_image_info", return_value=(manifest_digest, [diff_id])),
            patch.object(shutil, "disk_usage", return_value=shutil._ntuple_diskusage(100 * 2**30, 50 * 2**30, 50 * 2**30)),
            patch.object(subprocess, "run", return_value=subprocess.CompletedProcess(["docker", "load"], 0, b"", b"")),
        ):
            tag, img_id = loader.pull_and_load("org/repo:latest", expected_manifest_digest=manifest_digest)
        self.assertEqual(img_id, manifest_digest)
        self.assertEqual(loader._verified_config_digests[tag], cfg_digest)

        # Mismatched RootFS.Layers MUST fail closed on containerd store.
        with (
            patch.object(loader.opener, "open", side_effect=mock_open),
            patch.object(loader, "inspect_local_image", side_effect=[None, manifest_digest, None]),
            patch.object(loader, "inspect_local_image_info", return_value=(manifest_digest, ["sha256:" + "e" * 64])),
            patch.object(shutil, "disk_usage", return_value=shutil._ntuple_diskusage(100 * 2**30, 50 * 2**30, 50 * 2**30)),
            patch.object(subprocess, "run", return_value=subprocess.CompletedProcess(["docker", "load"], 0, b"", b"")),
            patch.object(pilot, "run_cmd", return_value=subprocess.CompletedProcess(["docker"], 0, b"", b"")),
        ):
            with self.assertRaises(ValueError):
                loader.pull_and_load("org/repo:latest", expected_manifest_digest=manifest_digest)


        # Truncated OCI blob raises ValueError with size mismatch (retried by fetch_blob); oversized raises ValueError.
        with self.assertRaises(ValueError):
            sa._stream_to_file_bounded(io.BytesIO(b"short"), io.BytesIO(), max_bytes=1024, expected_size=100)
        with self.assertRaises(ValueError):
            sa._stream_to_file_bounded(io.BytesIO(b"x" * 20), io.BytesIO(), max_bytes=10, expected_size=10)


if __name__ == "__main__":
    unittest.main()
