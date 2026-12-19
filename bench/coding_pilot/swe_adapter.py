"""Contamination-resistant Tier 2 real-repo SWE adapter and proxy-aware OCI loader.

Supports post-cutoff 2026 tasks from pinned HuggingFace dataset revisions
(nebius/SWE-rebench-leaderboard + SWE-bench-Live/MultiLang) with:
- Zero-spoiler frozen manifests (no raw gold_patch/test_patch in solver workspaces).
- Revision-pinned HF fetching (`&revision=...` + HTTP `x-revision` + SHA-256 verification).
- Pure-stdlib proxy-aware OCI loader binding loaded Docker image ID strictly to
  `manifest.config.digest`, with streaming byte caps, disk headroom checks, and
  harness-owned tag cleanup verification.
- Safe built-in deterministic test parsers (zero eval/exec, strict completion footers,
  exact 1-to-1 test identity with fail-closed ambiguity detection, crash rejection).
- Zero-LLM `--admit-gold-smoke` gate verifying permissions preflight, git contamination
  audit, strict negative control (F2P fails + P2P passes), and positive gold control.
- Fresh-container double-replay grading + wave-level `docker image rm` (<14 GiB peak disk).
"""

from __future__ import annotations

import base64
import concurrent.futures
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

HERE = Path(__file__).resolve().parent
if __package__:
    from . import pilot
else:
    if str(HERE) not in sys.path:
        sys.path.insert(0, str(HERE))
    import pilot

broker = pilot.broker

DEFAULT_MANIFEST_PATH = HERE / "swe_live_manifest.json"
DEFAULT_CUTOFF_DATE = "2026-01-01"
DEFAULT_PROXY = "http://127.0.0.1:1080"
DEFAULT_MAX_COMPRESSED_BYTES = int(3.2 * 1024**3)
DEFAULT_ADMIT_TIMEOUT_S = 180
DEFAULT_WALL_LIMIT_S = 900
DEFAULT_VERIFIER_TIMEOUT_S = 300
HARNESS_TAG_PREFIX = "rw-swe-temp-"
PRINT_START_MARKER = "__RW_PRINT_START__"
PRINT_END_RE = re.compile(r"__RW_PRINT_END_RC=(\d+)__")
OCI_DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}")
OCI_ACCEPT = ", ".join(
    (
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    )
)
BLOB_CHUNK_BYTES = 65536


@dataclass(frozen=True)
class SWELiveTaskMeta:
    instance_id: str
    dataset: str
    dataset_revision: str
    split: str
    row_index: int
    repo: str
    language: str
    base_commit: str
    created_at: str
    image_name: str
    oci_manifest_digest: str
    compressed_bytes: int
    workdir: str
    rebuild_cmds: tuple[str, ...]
    test_cmds: tuple[str, ...]
    print_cmds: tuple[str, ...]
    log_parser_kind: str
    fail_to_pass: tuple[str, ...]
    pass_to_pass: tuple[str, ...]
    prompt_sha256: str
    gold_patch_sha256: str
    test_patch_sha256: str
    admitted: bool = False
    verified_image_id: str = ""
    verified_config_digest: str = ""
    empty_elapsed_s: float | None = None
    gold_elapsed_s: float | None = None
    admission_receipt: Mapping[str, Any] | None = None


@dataclass(frozen=True)
class SWELiveRowPayload:
    instance_id: str
    dataset_revision: str
    base_commit: str
    problem_statement: str
    gold_patch: str
    test_patch: str


@dataclass(frozen=True)
class ParsedTestReport:
    results: dict[str, str]
    ambiguous_keys: frozenset[str]
    complete: bool
    detail: str = "ok"
    key_uids: Mapping[str, str] = ()  # type: ignore[assignment]
    uid_statuses: Mapping[str, str] = ()  # type: ignore[assignment]
    summary_consistent: bool = True
    summary_reason: str = "ok"
    summary_passed_count: int | None = None
    summary_total_count: int | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.key_uids, Mapping):
            object.__setattr__(self, "key_uids", {})
        if not isinstance(self.uid_statuses, Mapping):
            object.__setattr__(self, "uid_statuses", {})


@dataclass(frozen=True)
class SWEGradeOutcome:
    result: pilot.VerifierResult
    report_complete: bool
    f2p_failed_count: int
    f2p_explicit_failed_count: int
    p2p_failed_count: int
    ambiguous_ids: tuple[str, ...] = ()


class _StripAuthRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip registry Authorization headers when redirected to third-party blob CDNs."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and redirected.host != req.host:
            redirected.remove_header("Authorization")
        return redirected


def build_proxy_opener(proxy: str | None = None) -> urllib.request.OpenerDirector:
    effective = proxy if proxy is not None else os.environ.get("HTTPS_PROXY", DEFAULT_PROXY)
    handlers: list[Any] = [_StripAuthRedirectHandler()]
    if effective:
        handlers.insert(0, urllib.request.ProxyHandler({"https": effective, "http": effective}))
    return urllib.request.build_opener(*handlers)


def parse_image_ref(image_ref: str) -> tuple[str, str, str, str]:
    """Return (registry_host, repository, tag_or_digest, anonymous_token_url)."""
    ref = image_ref.strip()
    pilot.require(bool(ref) and " " not in ref, f"invalid image reference: {image_ref!r}")
    if ref.startswith("ghcr.io/"):
        registry = "ghcr.io"
        repo_tag = ref[len("ghcr.io/"):]
    elif ref.startswith("docker.io/"):
        registry = "registry-1.docker.io"
        repo_tag = ref[len("docker.io/"):]
    else:
        registry = "registry-1.docker.io"
        repo_tag = ref

    if "@" in repo_tag:
        repo, tag = repo_tag.split("@", 1)
    elif ":" in repo_tag:
        repo, tag = repo_tag.rsplit(":", 1)
    else:
        repo, tag = repo_tag, "latest"

    if registry == "registry-1.docker.io" and "/" not in repo:
        repo = "library/" + repo

    if registry == "ghcr.io":
        token_url = f"https://ghcr.io/token?service=ghcr.io&scope=repository:{repo}:pull"
    else:
        token_url = f"https://auth.docker.io/token?service=registry.docker.io&scope=repository:{repo}:pull"
    return registry, repo, tag, token_url


def harness_tag_for_digest(manifest_digest: str) -> str:
    pilot.require(OCI_DIGEST_RE.fullmatch(manifest_digest) is not None, f"invalid manifest digest: {manifest_digest!r}")
    return f"{HARNESS_TAG_PREFIX}{manifest_digest[7:31]}:latest"


def _stream_to_file_bounded(
    resp: Any,
    out_file: Any,
    *,
    max_bytes: int,
    expected_size: int | None = None,
) -> int:
    """Copy HTTP stream with hard streaming byte cap (aborts immediately on overflow)."""
    cap = min(max_bytes, expected_size) if expected_size is not None else max_bytes
    pilot.require(cap > 0, f"invalid byte cap: {cap}")
    downloaded = 0
    while True:
        chunk = resp.read(BLOB_CHUNK_BYTES)
        if not chunk:
            break
        downloaded += len(chunk)
        if downloaded > cap:
            raise ValueError(f"OCI download exceeded streaming byte cap ({downloaded} > {cap})")
        out_file.write(chunk)
    if expected_size is not None and downloaded != expected_size:
        raise ValueError(f"OCI blob size mismatch ({downloaded} != {expected_size})")
    return downloaded


class OciRegistryLoader:
    """Pure-stdlib proxy-aware linux/amd64 OCI loader for Docker Hub and GHCR."""

    def __init__(self, proxy: str | None = None):
        self.proxy = proxy if proxy is not None else os.environ.get("HTTPS_PROXY", DEFAULT_PROXY)
        self.opener = build_proxy_opener(self.proxy)
        self._verified_config_digests: dict[str, str] = {}
        self._resolved_manifest_digests: dict[str, str] = {}

    def _get_json(self, url: str, headers: Mapping[str, str] | None = None, timeout: float = 30) -> tuple[dict, Any]:
        hdrs = {"User-Agent": "repo-wizard-bench/1.0"}
        if headers:
            hdrs.update(headers)
        req = urllib.request.Request(url, headers=hdrs)
        with self.opener.open(req, timeout=timeout) as resp:
            raw = resp.read(16 * 1024 * 1024 + 1)
            pilot.require(len(raw) <= 16 * 1024 * 1024, "OCI JSON response exceeded 16 MiB")
            return json.loads(raw.decode("utf-8")), resp.headers

    def _fetch_token(self, token_url: str) -> str:
        hdrs: dict[str, str] = {}
        if token_url.startswith("https://auth.docker.io/"):
            user = os.environ.get("DOCKER_HUB_USER", "").strip()
            pat = os.environ.get("DOCKER_HUB_TOKEN", "").strip()
            if user and pat:
                raw = base64.b64encode(f"{user}:{pat}".encode("utf-8")).decode("ascii")
                hdrs["Authorization"] = f"Basic {raw}"
        doc, _ = self._get_json(token_url, headers=hdrs or None)
        token = doc.get("token") or doc.get("access_token")
        pilot.require(isinstance(token, str) and bool(token), f"missing registry token from {token_url}")
        return token

    def inspect_manifest(self, image_ref: str) -> tuple[str, int, int]:
        """Fetch only linux/amd64 manifest JSON (zero blobs); return (digest, compressed_bytes, layers)."""
        registry, repo, tag, token_url = parse_image_ref(image_ref)
        token = self._fetch_token(token_url)
        hdrs = {"Authorization": f"Bearer {token}", "Accept": OCI_ACCEPT}
        manifest, resp_hdrs = self._get_json(f"https://{registry}/v2/{repo}/manifests/{tag}", hdrs)
        digest = resp_hdrs.get("Docker-Content-Digest") or ""
        if "manifests" in manifest:
            amd = [
                m for m in manifest["manifests"]
                if (m.get("platform") or {}).get("architecture") == "amd64"
                and (m.get("platform") or {}).get("os", "linux") == "linux"
            ]
            pilot.require(bool(amd), f"no linux/amd64 manifest in index for {image_ref}")
            digest = amd[0]["digest"]
            manifest, resp_hdrs = self._get_json(f"https://{registry}/v2/{repo}/manifests/{digest}", hdrs)
            digest = resp_hdrs.get("Docker-Content-Digest") or digest
        layers = manifest.get("layers", [])
        pilot.require(bool(layers), f"empty layers in manifest for {image_ref}")
        size_bytes = sum(int(x.get("size", 0)) for x in layers) + int((manifest.get("config") or {}).get("size", 0))
        return digest, size_bytes, len(layers)

    def inspect_local_image_info(self, ref: str) -> tuple[str, list[str] | None] | None:
        proc = pilot.run_cmd("docker", "image", "inspect", ref, timeout=30, check=False)
        if proc.returncode != 0:
            return None
        info = json.loads(proc.stdout.decode("utf-8"))[0]
        pilot.require(info.get("Architecture") == "amd64" and info.get("Os") == "linux", "wrong local image platform")
        rootfs = info.get("RootFS")
        layers = rootfs.get("Layers") if isinstance(rootfs, dict) and isinstance(rootfs.get("Layers"), list) else None
        return str(info["Id"]), ([str(x) for x in layers] if layers is not None else None)

    def inspect_local_image(self, ref: str) -> str | None:
        res = self.inspect_local_image_info(ref)
        return res[0] if res is not None else None

    def _cleanup_partial_image(self, ref: str) -> None:
        # P1 #11: Reuse verified harness-tag-only cleanup (never silently ignore failed removal or raw IDs).
        if ref.startswith(HARNESS_TAG_PREFIX):
            self.release_image(ref)

    def pull_and_load(
        self,
        image_ref: str,
        *,
        expected_manifest_digest: str,
        expected_config_digest: str | None = None,
        expected_image_id: str | None = None,
        local_tag: str | None = None,
        max_compressed_bytes: int = DEFAULT_MAX_COMPRESSED_BYTES,
    ) -> tuple[str, str]:
        """Pull linux/amd64 OCI image via HTTPS_PROXY and bind loaded ID strictly to manifest.config.digest."""
        pilot.require(
            OCI_DIGEST_RE.fullmatch(expected_manifest_digest) is not None,
            f"expected_manifest_digest must be a pinned sha256 digest: {expected_manifest_digest!r}",
        )
        if expected_config_digest is not None:
            pilot.require(
                OCI_DIGEST_RE.fullmatch(expected_config_digest) is not None,
                f"expected_config_digest must be a pinned sha256 digest: {expected_config_digest!r}",
            )
        if expected_image_id is not None:
            pilot.require(
                OCI_DIGEST_RE.fullmatch(expected_image_id) is not None,
                f"expected_image_id must be a pinned sha256 digest: {expected_image_id!r}",
            )
        effective_tag = local_tag or harness_tag_for_digest(expected_manifest_digest)
        pilot.require(
            effective_tag.startswith(HARNESS_TAG_PREFIX),
            f"local_tag must use harness-owned prefix {HARNESS_TAG_PREFIX!r}: {effective_tag!r}",
        )

        # P0 #5: No unvalidated cache fast-path. ALWAYS fetch & digest-verify oci_manifest_digest ->
        # manifest.config.digest before checking or reusing any local Docker image tag.
        registry, repo, _, token_url = parse_image_ref(image_ref)
        token = self._fetch_token(token_url)
        base_url = f"https://{registry}/v2/{repo}/"

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="cp-oci-") as tmp:
            folder = Path(tmp) / "oci"

            def fetch_blob(
                digest_or_tag: str,
                kind: str = "blobs/",
                *,
                expected_size: int | None = None,
                max_bytes: int = max_compressed_bytes,
            ) -> tuple[Path, str]:
                if kind == "blobs/":
                    pilot.require(OCI_DIGEST_RE.fullmatch(digest_or_tag) is not None, f"bad blob digest: {digest_or_tag}")
                hdrs = {"Authorization": f"Bearer {token}", "User-Agent": "repo-wizard-bench/1.0"}
                if kind == "manifests/":
                    hdrs["Accept"] = OCI_ACCEPT
                for attempt in range(4):
                    tmp_file = Path(tmp) / f"dl-{attempt}-{hashlib.sha256(digest_or_tag.encode()).hexdigest()[:12]}"
                    try:
                        req = urllib.request.Request(base_url + kind + digest_or_tag, headers=hdrs)
                        with self.opener.open(req, timeout=120) as resp, tmp_file.open("wb") as out_f:
                            _stream_to_file_bounded(
                                resp,
                                out_f,
                                max_bytes=max_bytes,
                                expected_size=expected_size,
                            )
                            content_digest = resp.headers.get("Docker-Content-Digest") or ""
                        actual_digest = "sha256:" + pilot.sha256_file(tmp_file)
                        if kind == "blobs/" or OCI_DIGEST_RE.fullmatch(digest_or_tag):
                            pilot.require(actual_digest == digest_or_tag, f"digest mismatch for {digest_or_tag}")
                        final_digest = content_digest if OCI_DIGEST_RE.fullmatch(content_digest) else actual_digest
                        dest = folder / "blobs" / final_digest.replace(":", "/")
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        tmp_file.replace(dest)
                        return dest, final_digest
                    except ValueError as exc:
                        tmp_file.unlink(missing_ok=True)
                        if "OCI blob size mismatch" in str(exc) and attempt < 3:
                            time.sleep(2 * (attempt + 1))
                            continue
                        raise
                    except Exception:
                        tmp_file.unlink(missing_ok=True)
                        if attempt == 3:
                            raise
                        time.sleep(2 * (attempt + 1))
                raise RuntimeError("unreachable")

            m_path, top_digest = fetch_blob(expected_manifest_digest, "manifests/", max_bytes=16 * 1024 * 1024)
            pilot.require(top_digest == expected_manifest_digest, f"manifest digest drift: {top_digest}")
            m_digest = top_digest
            manifest = json.loads(m_path.read_bytes())
            if "manifests" in manifest:
                amd = next(
                    (
                        z for z in manifest["manifests"]
                        if (z.get("platform") or {}).get("architecture") == "amd64"
                        and (z.get("platform") or {}).get("os", "linux") == "linux"
                    ),
                    None,
                )
                pilot.require(amd is not None, f"no linux/amd64 entry in {image_ref}")
                m_path, m_digest = fetch_blob(amd["digest"], "manifests/", max_bytes=16 * 1024 * 1024)
                pilot.require(m_digest == amd["digest"], f"child manifest digest drift: {m_digest}")
                manifest = json.loads(m_path.read_bytes())

            cfg_meta = manifest.get("config") or {}
            expected_cfg_digest = str(cfg_meta.get("digest") or "")
            cfg_size = int(cfg_meta.get("size", 0))
            pilot.require(OCI_DIGEST_RE.fullmatch(expected_cfg_digest) is not None, "invalid manifest.config.digest")
            pilot.require(cfg_size > 0, "invalid manifest.config.size")
            if expected_config_digest is not None:
                pilot.require(
                    expected_cfg_digest == expected_config_digest,
                    f"manifest.config.digest {expected_cfg_digest} != pinned config digest {expected_config_digest}",
                )
            allowed_loaded_ids = {expected_cfg_digest, m_digest}
            if expected_image_id is not None:
                pilot.require(
                    expected_image_id in allowed_loaded_ids,
                    f"expected_image_id {expected_image_id} not bound to manifest ({m_digest}) or config ({expected_cfg_digest})",
                )
            self._verified_config_digests[effective_tag] = expected_cfg_digest
            self._resolved_manifest_digests[effective_tag] = m_digest

            # Reuse local tag ONLY AFTER manifest verification confirms Id matches verified config or manifest digest.
            existing = self.inspect_local_image(effective_tag)
            if existing is not None and existing in allowed_loaded_ids and (
                expected_image_id is None or existing == expected_image_id
            ):
                return effective_tag, existing

            layers = manifest.get("layers") or []
            pilot.require(bool(layers), f"empty layers in manifest for {image_ref}")
            layer_sizes: dict[str, int] = {}
            for entry in layers:
                d = str(entry.get("digest") or "")
                sz = int(entry.get("size", 0))
                pilot.require(OCI_DIGEST_RE.fullmatch(d) is not None and sz > 0, f"invalid layer entry: {entry}")
                layer_sizes[d] = sz
            total_compressed = cfg_size + sum(int(entry["size"]) for entry in layers)
            pilot.require(
                0 < total_compressed <= max_compressed_bytes,
                f"image compressed size {total_compressed} exceeds cap {max_compressed_bytes}",
            )

            # P1 #10: Additive disk headroom (preserve >= 12 GiB free even after 4x layer expansion).
            # On macOS/OrbStack, sparse VM disk reclaim after `docker rmi` lags by a few seconds;
            # poll briefly when transiently below headroom before failing closed.
            required_before = pilot.MIN_FREE_DISK_BYTES + 4 * total_compressed
            free_before = shutil.disk_usage("/tmp").free
            wait_s = getattr(self, "disk_reclaim_wait_s", 45.0)
            if free_before < required_before and sys.platform == "darwin" and wait_s > 0:
                deadline_reclaim = time.monotonic() + wait_s
                while free_before < required_before and time.monotonic() < deadline_reclaim:
                    time.sleep(min(3.0, max(0.05, deadline_reclaim - time.monotonic())))
                    free_before = shutil.disk_usage("/tmp").free
            pilot.require(
                free_before >= required_before,
                f"insufficient disk headroom for {total_compressed / 1024**3:.2f} GiB image "
                f"({free_before / 1024**3:.2f} GiB free < {required_before / 1024**3:.2f} GiB required)",
            )

            cfg_path, _ = fetch_blob(
                expected_cfg_digest,
                "blobs/",
                expected_size=cfg_size,
                max_bytes=min(max_compressed_bytes, 64 * 1024 * 1024),
            )
            cfg = json.loads(cfg_path.read_bytes())
            pilot.require(cfg.get("architecture") == "amd64" and cfg.get("os") == "linux", "non-linux/amd64 image")

            unique_layers = list(layer_sizes.items())
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                list(
                    pool.map(
                        lambda item: fetch_blob(
                            item[0],
                            "blobs/",
                            expected_size=item[1],
                            max_bytes=min(max_compressed_bytes, item[1]),
                        ),
                        unique_layers,
                    )
                )

            index = {
                "schemaVersion": 2,
                "manifests": [
                    {
                        "mediaType": manifest.get("mediaType", "application/vnd.docker.distribution.manifest.v2+json"),
                        "digest": m_digest,
                        "size": m_path.stat().st_size,
                        "annotations": {
                            "org.opencontainers.image.ref.name": effective_tag,
                            "io.containerd.image.name": "docker.io/library/" + effective_tag,
                        },
                    }
                ],
            }
            (folder / "index.json").write_text(json.dumps(index), encoding="utf-8")
            (folder / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}', encoding="utf-8")

            loaded_id: str | None = None
            try:
                with subprocess.Popen(
                    ["tar", "-C", str(folder), "-cf", "-", "index.json", "oci-layout", "blobs"],
                    stdout=subprocess.PIPE,
                    env={**os.environ, "COPYFILE_DISABLE": "1"},
                ) as tar_stream:
                    load_proc = subprocess.run(
                        ["docker", "load"],
                        stdin=tar_stream.stdout,
                        capture_output=True,
                        timeout=600,
                        check=False,
                    )
                    tar_rc = tar_stream.wait()
                    pilot.require(
                        tar_rc == 0 and load_proc.returncode == 0,
                        f"docker load failed: {load_proc.stderr.decode(errors='replace')[:300]}",
                    )

                loaded_id = self.inspect_local_image(effective_tag)
                pilot.require(
                    loaded_id in allowed_loaded_ids,
                    f"loaded Docker image Id {loaded_id!r} not in verified digests ({expected_cfg_digest!r}, {m_digest!r})",
                )
                if expected_image_id is not None:
                    pilot.require(
                        loaded_id == expected_image_id,
                        f"loaded Docker image Id {loaded_id!r} != pinned image ID {expected_image_id!r}",
                    )
                if loaded_id == m_digest:
                    info_tuple = self.inspect_local_image_info(effective_tag)
                    expected_diff_ids = (cfg.get("rootfs") or {}).get("diff_ids")
                    if info_tuple is not None and info_tuple[1] is not None and isinstance(expected_diff_ids, list) and expected_diff_ids:
                        pilot.require(
                            info_tuple[1] == [str(x) for x in expected_diff_ids],
                            "loaded containerd RootFS.Layers != verified config rootfs.diff_ids",
                        )
                free_after = shutil.disk_usage("/tmp").free
                pilot.require(
                    free_after >= pilot.MIN_FREE_DISK_BYTES,
                    f"post-load disk headroom breached ({free_after / 1024**3:.2f} GiB free < 12 GiB)",
                )
            except BaseException:
                self._cleanup_partial_image(effective_tag)
                raise

        assert loaded_id is not None
        return effective_tag, loaded_id

    def release_image(self, ref: str) -> None:
        """P1 #11: Remove ONLY harness-owned tags (never raw image IDs) and verify tag absence."""
        pilot.require(
            ref.startswith(HARNESS_TAG_PREFIX),
            f"refusing to remove non-harness image ref: {ref!r}",
        )
        proc = pilot.run_cmd("docker", "image", "rm", ref, timeout=120, check=False)
        still_tagged = self.inspect_local_image(ref)
        if still_tagged is not None:
            raise RuntimeError(f"failed to reclaim harness image tag {ref}: {proc.stderr.decode(errors='replace')[:200]}")
        if proc.returncode != 0:
            err_l = proc.stderr.decode(errors="replace").lower()
            if "no such image" not in err_l and "not found" not in err_l:
                raise RuntimeError(f"docker image rm returned {proc.returncode} for {ref}: {err_l[:200]}")


def _validate_admission_receipt(
    raw: Mapping[str, Any],
    iid: str,
    *,
    manifest_admission_version: int | None = None,
) -> Mapping[str, Any]:
    """P0 #1: Strict fail-closed validation binding admission receipt to task, image, digests, and timing."""
    receipt = raw.get("admission_receipt")
    pilot.require(isinstance(receipt, Mapping), f"admitted task {iid} missing admission_receipt")

    fmt_ver = receipt.get("admission_format_version", 1)
    pilot.require(
        type(fmt_ver) is int and fmt_ver in (1, 2),
        f"admitted task {iid} unsupported admission_format_version: {fmt_ver!r}",
    )
    if manifest_admission_version is not None:
        pilot.require(
            type(manifest_admission_version) is int and manifest_admission_version in (1, 2),
            f"admitted task {iid} unsupported manifest admission_format_version: {manifest_admission_version!r}",
        )
        pilot.require(
            fmt_ver >= manifest_admission_version,
            f"admitted task {iid} admission_format_version downgrade ({fmt_ver} < {manifest_admission_version})",
        )

    verified_id = str(raw.get("verified_image_id") or "")
    verified_cfg = str(raw.get("verified_config_digest") or receipt.get("verified_config_digest") or "")
    resolved_manifest = str(receipt.get("resolved_manifest_digest") or raw.get("oci_manifest_digest") or "")
    pilot.require(OCI_DIGEST_RE.fullmatch(verified_id) is not None, f"admitted task {iid} invalid verified_image_id")
    pilot.require(
        OCI_DIGEST_RE.fullmatch(verified_cfg) is not None
        and verified_id in (verified_cfg, raw.get("oci_manifest_digest"), resolved_manifest),
        f"admitted task {iid} verified_config_digest mismatch",
    )
    pilot.require(receipt.get("task_id") == iid, f"admitted task {iid} receipt task_id mismatch")
    pilot.require(receipt.get("verifier_image") == verified_id, f"admitted task {iid} receipt verifier_image mismatch")
    pilot.require(
        receipt.get("verified_config_digest") == verified_cfg,
        f"admitted task {iid} receipt verified_config_digest mismatch",
    )
    pilot.require(
        receipt.get("oci_manifest_digest") == raw.get("oci_manifest_digest"),
        f"admitted task {iid} receipt oci_manifest_digest mismatch",
    )
    tests_sha = str(receipt.get("tests_sha256") or "").strip()
    pilot.require(
        bool(tests_sha) and tests_sha == raw.get("test_patch_sha256"),
        f"admitted task {iid} receipt tests_sha256 missing or mismatched",
    )
    for key in ("prompt_sha256", "gold_patch_sha256", "test_patch_sha256"):
        pilot.require(
            bool(str(receipt.get(key) or "").strip()) and receipt.get(key) == raw.get(key),
            f"admitted task {iid} receipt {key} mismatch",
        )
    pilot.require(
        receipt.get("resolved_dataset_revision") == raw.get("dataset_revision"),
        f"admitted task {iid} admission_receipt revision mismatch",
    )
    pilot.require(receipt.get("permissions_preflight_ok") is True, f"admitted task {iid} failed permissions preflight")
    pilot.require(receipt.get("contamination_audit_ok") is True, f"admitted task {iid} failed contamination audit")

    limit_s = receipt.get("verifier_limit_s", DEFAULT_VERIFIER_TIMEOUT_S)
    pilot.require(
        type(limit_s) is int and 0 < limit_s <= DEFAULT_VERIFIER_TIMEOUT_S,
        f"admitted task {iid} invalid verifier_limit_s: {limit_s!r}",
    )
    max_ms = limit_s * 1000

    neg = receipt.get("negative_control")
    pos = receipt.get("positive_control")
    pilot.require(isinstance(neg, Mapping) and isinstance(pos, Mapping), f"admitted task {iid} missing control receipts")
    require_replay = fmt_ver >= 2 or ("positive_control_replay" in receipt)
    pos_replay = receipt.get("positive_control_replay")
    if require_replay:
        pilot.require(
            isinstance(pos_replay, Mapping),
            f"admitted task {iid} missing or invalid positive_control_replay",
        )

    controls: list[tuple[str, Mapping[str, Any]]] = [
        ("negative_control", neg),
        ("positive_control", pos),
    ]
    if pos_replay is not None:
        controls.append(("positive_control_replay", pos_replay))

    for label, ctrl in controls:
        pilot.require(ctrl.get("task_id") == iid, f"admitted task {iid} {label} task_id mismatch")
        pilot.require(ctrl.get("verifier_image") == verified_id, f"admitted task {iid} {label} verifier_image mismatch")
        pilot.require(
            bool(str(ctrl.get("tests_sha256") or "").strip()) and ctrl.get("tests_sha256") == tests_sha,
            f"admitted task {iid} {label} tests_sha256 mismatch",
        )
        ems = ctrl.get("elapsed_ms")
        pilot.require(
            type(ems) is int and 0 < ems <= max_ms,
            f"admitted task {iid} {label} elapsed_ms out of bounds: {ems!r} (max {max_ms})",
        )
        es = ctrl.get("elapsed_s")
        if es is not None or fmt_ver >= 2:
            pilot.require(
                isinstance(es, (int, float)) and not isinstance(es, bool) and 0 < float(es) <= limit_s,
                f"admitted task {iid} {label} elapsed_s out of bounds: {es!r} (max {limit_s})",
            )

    pilot.require(
        neg.get("reward") == 0
        and neg.get("test_patch_applied") is True
        and neg.get("report_complete") is True
        and type(neg.get("tests_executed")) is int
        and neg["tests_executed"] >= 1
        and type(neg.get("f2p_explicit_failed_count")) is int
        and neg["f2p_explicit_failed_count"] >= 1
        and neg.get("p2p_failed_count") == 0
        and type(neg.get("exit_code")) is int
        and 0 <= neg["exit_code"] < 126
        and neg["exit_code"] != 124,
        f"admitted task {iid} invalid negative_control receipt",
    )
    pilot.require(
        pos.get("reward") == 1
        and pos.get("test_patch_applied") is True
        and pos.get("report_complete") is True
        and type(pos.get("tests_executed")) is int
        and pos["tests_executed"] >= 1
        and pos.get("f2p_failed_count") == 0
        and pos.get("p2p_failed_count") == 0
        and pos.get("exit_code") == 0,
        f"admitted task {iid} invalid positive_control receipt",
    )
    if pos_replay is not None:
        pilot.require(
            pos_replay.get("reward") == 1
            and pos_replay.get("test_patch_applied") is True
            and pos_replay.get("report_complete") is True
            and type(pos_replay.get("tests_executed")) is int
            and pos_replay["tests_executed"] == pos["tests_executed"]
            and pos_replay.get("f2p_failed_count") == 0
            and pos_replay.get("p2p_failed_count") == 0
            and pos_replay.get("exit_code") == 0,
            f"admitted task {iid} invalid positive_control_replay receipt",
        )
    return receipt


def load_swe_manifest(
    manifest_path: Path = DEFAULT_MANIFEST_PATH,
    *,
    cutoff_created_at: str = DEFAULT_CUTOFF_DATE,
    languages: Sequence[str] | None = None,
    task_ids: Sequence[str] | None = None,
    require_admitted: bool = False,
    max_compressed_bytes: int = DEFAULT_MAX_COMPRESSED_BYTES,
) -> tuple[dict[str, Any], list[SWELiveTaskMeta]]:
    """Load and fail-closed validate a frozen SWE-Live / SWE-rebench candidate or admitted manifest."""
    doc = pilot.read_json(manifest_path)
    pilot.require(isinstance(doc, dict) and isinstance(doc.get("tasks"), list), "invalid SWE manifest structure")
    lang_set = {x.lower() for x in languages} if languages else None
    id_set = set(task_ids) if task_ids else None

    seen_ids: set[str] = set()
    items: list[SWELiveTaskMeta] = []
    for raw in doc["tasks"]:
        pilot.require(isinstance(raw, dict), "invalid task row in manifest")
        iid = str(raw.get("instance_id") or "").strip()
        pilot.require(bool(iid) and iid not in seen_ids, f"invalid or duplicate instance_id: {iid!r}")
        seen_ids.add(iid)

        created = str(raw.get("created_at") or "").strip()
        pilot.require(created >= cutoff_created_at, f"task {iid} created_at={created!r} violates cutoff {cutoff_created_at}")

        compressed = int(raw.get("compressed_bytes", 0))
        pilot.require(0 < compressed <= max_compressed_bytes, f"task {iid} compressed_bytes={compressed} exceeds cap")

        digest = str(raw.get("oci_manifest_digest") or "")
        pilot.require(OCI_DIGEST_RE.fullmatch(digest) is not None, f"task {iid} missing valid oci_manifest_digest")

        f2p = tuple(str(x) for x in raw.get("fail_to_pass", ()) if str(x).strip())
        p2p = tuple(str(x) for x in raw.get("pass_to_pass", ()) if str(x).strip())
        pilot.require(bool(f2p) and bool(p2p), f"task {iid} must specify non-empty fail_to_pass and pass_to_pass")

        for req_key in (
            "dataset",
            "dataset_revision",
            "split",
            "repo",
            "language",
            "base_commit",
            "image_name",
            "prompt_sha256",
            "gold_patch_sha256",
            "test_patch_sha256",
        ):
            pilot.require(bool(str(raw.get(req_key) or "").strip()), f"task {iid} missing {req_key}")

        # Never embed raw gold_patch or test_patch inside the shared manifest JSON.
        pilot.require(
            "gold_patch" not in raw and "test_patch" not in raw and "patch" not in raw,
            f"manifest must not embed raw gold/test patches ({iid})",
        )

        admitted = bool(raw.get("admitted", False))
        verified_id = str(raw.get("verified_image_id") or "")
        verified_cfg = str(raw.get("verified_config_digest") or "")
        receipt: Mapping[str, Any] | None = raw.get("admission_receipt")
        if require_admitted:
            if not admitted:
                continue
            pilot.require(OCI_DIGEST_RE.fullmatch(verified_id) is not None, f"admitted task {iid} missing verified_image_id")
            receipt = _validate_admission_receipt(
                raw,
                iid,
                manifest_admission_version=doc.get("admission_format_version"),
            )
            verified_cfg = str(receipt["verified_config_digest"])

        lang = str(raw["language"]).lower()
        if lang_set is not None and lang not in lang_set:
            continue
        if id_set is not None and iid not in id_set:
            continue

        items.append(
            SWELiveTaskMeta(
                instance_id=iid,
                dataset=str(raw["dataset"]),
                dataset_revision=str(raw["dataset_revision"]),
                split=str(raw["split"]),
                row_index=int(raw["row_index"]),
                repo=str(raw["repo"]),
                language=lang,
                base_commit=str(raw["base_commit"]),
                created_at=created,
                image_name=str(raw["image_name"]),
                oci_manifest_digest=digest,
                compressed_bytes=compressed,
                workdir=str(raw.get("workdir") or "/testbed"),
                rebuild_cmds=tuple(str(x) for x in raw.get("rebuild_cmds", ()) if str(x).strip()),
                test_cmds=tuple(str(x) for x in raw.get("test_cmds", ()) if str(x).strip()),
                print_cmds=tuple(str(x) for x in raw.get("print_cmds", ()) if str(x).strip()),
                log_parser_kind=str(raw.get("log_parser_kind") or "pytest_ra"),
                fail_to_pass=f2p,
                pass_to_pass=p2p,
                prompt_sha256=str(raw["prompt_sha256"]),
                gold_patch_sha256=str(raw["gold_patch_sha256"]),
                test_patch_sha256=str(raw["test_patch_sha256"]),
                admitted=admitted,
                verified_image_id=verified_id,
                verified_config_digest=verified_cfg or verified_id,
                empty_elapsed_s=raw.get("empty_elapsed_s"),
                gold_elapsed_s=raw.get("gold_elapsed_s"),
                admission_receipt=receipt,
            )
        )
    pilot.require(bool(items), "no SWE-Live tasks matched filter (or none admitted)")
    return doc, items


def materialize_row_payload(
    meta: SWELiveTaskMeta,
    cache_dir: Path,
    *,
    proxy: str | None = None,
    offline: bool = False,
) -> SWELiveRowPayload:
    """Load and cryptographically verify a revision-pinned SWE row inside host-only cache_dir."""
    row_file = cache_dir / "rows" / f"{meta.instance_id}.json"
    if row_file.is_file():
        raw = pilot.read_json(row_file)
    else:
        pilot.require(not offline, f"offline cache miss for {meta.instance_id}")
        opener = build_proxy_opener(proxy)
        url = (
            "https://datasets-server.huggingface.co/rows?"
            f"dataset={urllib.parse.quote(meta.dataset)}&config=default"
            f"&split={urllib.parse.quote(meta.split)}&offset={meta.row_index}&length=1"
            f"&revision={urllib.parse.quote(meta.dataset_revision)}"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "repo-wizard-bench/1.0"})
        served_rev = ""
        batch = None
        for attempt in range(6):
            try:
                with opener.open(req, timeout=30) as resp:
                    served_rev = (resp.headers.get("x-revision") or "").strip()
                    pilot.require(
                        served_rev == meta.dataset_revision,
                        f"HF revision mismatch for {meta.instance_id}: served={served_rev!r} expected={meta.dataset_revision!r}",
                    )
                    batch = json.loads(resp.read().decode("utf-8"))
                break
            except urllib.error.HTTPError as exc:
                if exc.code in (429, 500, 502, 503, 504) and attempt < 5:
                    retry_after = exc.headers.get("Retry-After") if exc.headers else None
                    try:
                        delay = float(retry_after) if retry_after else 0.0
                    except ValueError:
                        delay = 0.0
                    time.sleep(max(delay, min(30.0, 2.0 * (2**attempt))))
                    continue
                raise
        assert batch is not None
        rows = batch.get("rows") or []
        pilot.require(len(rows) == 1, f"unexpected HF row count for {meta.instance_id}")
        r = rows[0]["row"]
        raw = {
            "instance_id": str(r.get("instance_id") or ""),
            "dataset_revision": served_rev,
            "base_commit": str(r.get("base_commit") or ""),
            "problem_statement": str(r.get("problem_statement") or ""),
            "gold_patch": str(r.get("patch") or ""),
            "test_patch": str(r.get("test_patch") or ""),
        }
        # Verify revision + SHA-256 digests BEFORE persisting to cache.
        _verify_row_payload(meta, raw)
        row_file.parent.mkdir(parents=True, exist_ok=True)
        pilot.save_json(row_file, raw)

    return _verify_row_payload(meta, raw)


def _verify_row_payload(meta: SWELiveTaskMeta, raw: Mapping[str, Any]) -> SWELiveRowPayload:
    iid = str(raw.get("instance_id") or "")
    rev = str(raw.get("dataset_revision") or "")
    base_commit = str(raw.get("base_commit") or "")
    problem = str(raw.get("problem_statement") or "")
    gold_patch = str(raw.get("gold_patch") or "")
    test_patch = str(raw.get("test_patch") or "")

    pilot.require(iid == meta.instance_id, f"row instance_id mismatch: {iid} != {meta.instance_id}")
    pilot.require(rev == meta.dataset_revision, f"row dataset_revision mismatch for {iid}: {rev!r} != {meta.dataset_revision!r}")
    pilot.require(base_commit == meta.base_commit, f"row base_commit mismatch for {meta.instance_id}")
    pilot.require(broker.digest(problem.encode("utf-8")) == meta.prompt_sha256, f"prompt_sha256 mismatch for {iid}")
    pilot.require(broker.digest(gold_patch.encode("utf-8")) == meta.gold_patch_sha256, f"gold_patch_sha256 mismatch for {iid}")
    pilot.require(broker.digest(test_patch.encode("utf-8")) == meta.test_patch_sha256, f"test_patch_sha256 mismatch for {iid}")

    return SWELiveRowPayload(
        instance_id=iid,
        dataset_revision=rev,
        base_commit=base_commit,
        problem_statement=problem,
        gold_patch=gold_patch,
        test_patch=test_patch,
    )


def _extract_json_objects_strict(text: str) -> tuple[list[dict[str, Any]], bool]:
    """Extract top-level JSON objects without eval and flag truncated trailing JSON."""
    decoder = json.JSONDecoder()
    objs: list[dict[str, Any]] = []
    idx = 0
    length = len(text)
    last_end = 0
    while idx < length:
        pos = text.find("{", idx)
        if pos < 0:
            break
        try:
            obj, end = decoder.raw_decode(text, pos)
        except json.JSONDecodeError:
            idx = pos + 1
            continue
        if isinstance(obj, dict):
            objs.append(obj)
            last_end = end
        idx = end
    tail = text[last_end:]
    has_truncated_tail = bool(objs) and "{" in tail and "}" not in tail
    return objs, has_truncated_tail


def _finalize_key_map(
    key_uids: Mapping[str, set[str]],
    key_status: Mapping[str, str],
) -> tuple[dict[str, str], dict[str, str], frozenset[str]]:
    """Produce strictly 1-to-1 exact results + UID map and set of ambiguous duplicate keys."""
    exact: dict[str, str] = {}
    exact_uids: dict[str, str] = {}
    ambiguous: set[str] = set()
    for key, uids in key_uids.items():
        if len(uids) == 1:
            exact[key] = key_status[key]
            exact_uids[key] = next(iter(uids))
        else:
            ambiguous.add(key)
    return exact, exact_uids, frozenset(ambiguous)


def parse_swe_test_log_strict(kind: str, output: str) -> ParsedTestReport:
    """Safe built-in multi-language parsers enforcing completion footers, summary consistency, and injective UIDs."""
    key_uids: dict[str, set[str]] = {}
    key_status: dict[str, str] = {}
    uid_statuses: dict[str, str] = {}

    def _add(key: str, uid: str, status: str) -> None:
        if uid:
            uid_statuses[uid] = status
        if not key:
            return
        key_uids.setdefault(key, set()).add(uid)
        key_status[key] = status

    if kind == "pytest_ra":
        pat = re.compile(r"^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\s+(\S+)")
        idx = 0
        for line in output.splitlines():
            m = pat.match(line.strip())
            if not m:
                continue
            idx += 1
            status_raw, test_id = m.group(1), m.group(2)
            if status_raw in ("PASSED", "XPASS"):
                mapped = "PASSED"
            elif status_raw in ("SKIPPED", "XFAIL"):
                mapped = "SKIPPED"
            else:
                mapped = status_raw
            _add(test_id, f"pytest:{idx}", mapped)
        footer_match = re.search(
            r"={3,}\s+([^\n]*\b(?:passed|failed|error|errors|skipped|xfailed|xpassed|deselected)\b[^\n]*)={3,}",
            output,
        ) or re.search(r"([^\n]*\b\d+\s+(?:passed|failed|skipped|errors?)\b[^\n]*\bin\s+\d+(?:\.\d+)?s\b[^\n]*)", output)
        has_footer = bool(footer_match)
        summary_ok = True
        summary_reason = "ok"
        summary_passed: int | None = None
        if footer_match:
            ft = footer_match.group(1)
            m_fail = re.search(r"\b(\d+)\s+(?:failed|errors?)\b", ft)
            if m_fail and int(m_fail.group(1)) > 0:
                summary_ok = False
                summary_reason = "summary_has_failed_tests"
            m_pass = re.search(r"\b(\d+)\s+passed\b", ft)
            if m_pass:
                summary_passed = int(m_pass.group(1))
                if summary_passed <= 0 and summary_ok:
                    summary_ok = False
                    summary_reason = "summary_zero_passed_tests"
        exact, exact_uids, amb = _finalize_key_map(key_uids, key_status)
        return ParsedTestReport(
            exact,
            amb,
            complete=has_footer,
            detail="ok" if has_footer else "missing_pytest_footer",
            key_uids=exact_uids,
            uid_statuses=uid_statuses,
            summary_consistent=summary_ok,
            summary_reason=summary_reason,
            summary_passed_count=summary_passed,
        )

    if kind == "go_test_json":
        started_pkgs: set[str] = set()
        finished_pkgs: set[str] = set()
        pkg_done_events = 0
        pkg_failed = False
        truncated_json = False
        idx = 0
        for line in output.splitlines():
            s = line.strip()
            if not s or not s.startswith("{"):
                continue
            try:
                ev = json.loads(s)
            except ValueError:
                truncated_json = True
                continue
            if not isinstance(ev, dict):
                continue
            action = ev.get("Action")
            test = ev.get("Test")
            pkg = str(ev.get("Package") or "")
            if pkg and action in ("start", "run"):
                started_pkgs.add(pkg)
            if not test:
                if pkg and action in ("pass", "fail", "skip"):
                    finished_pkgs.add(pkg)
                    pkg_done_events += 1
                    if action == "fail":
                        pkg_failed = True
                continue
            if action not in ("pass", "fail", "skip"):
                continue
            idx += 1
            mapped = {"pass": "PASSED", "fail": "FAILED", "skip": "SKIPPED"}[action]
            uid = f"{pkg}::{test}#{idx}"
            if pkg:
                _add(f"{pkg}/{test}", uid, mapped)
                _add(f"{pkg}.{test}", uid, mapped)
            _add(str(test), uid, mapped)
        complete = (not truncated_json) and pkg_done_events >= 1 and started_pkgs <= finished_pkgs
        detail = "ok" if complete else ("truncated_go_json" if truncated_json else "incomplete_go_packages")
        exact, exact_uids, amb = _finalize_key_map(key_uids, key_status)
        return ParsedTestReport(
            exact,
            amb,
            complete=complete,
            detail=detail,
            key_uids=exact_uids,
            uid_statuses=uid_statuses,
            summary_consistent=not pkg_failed,
            summary_reason="summary_pkg_failed" if pkg_failed else "ok",
        )

    if kind == "go_test_text":
        pat = re.compile(r"^\s*---\s+(PASS|FAIL|SKIP):\s+(\S+)")
        idx = 0
        for line in output.splitlines():
            m = pat.match(line)
            if m:
                idx += 1
                mapped = {"PASS": "PASSED", "FAIL": "FAILED", "SKIP": "SKIPPED"}[m.group(1)]
                _add(m.group(2), f"gotext:{idx}", mapped)
        has_footer = bool(re.search(r"^(?:ok|FAIL)\s+\S+|^(?:PASS|FAIL)$", output, re.M))
        has_fail_footer = bool(re.search(r"^FAIL(?:\s+\S+)?$", output, re.M))
        exact, exact_uids, amb = _finalize_key_map(key_uids, key_status)
        return ParsedTestReport(
            exact,
            amb,
            complete=has_footer,
            detail="ok" if has_footer else "missing_go_footer",
            key_uids=exact_uids,
            uid_statuses=uid_statuses,
            summary_consistent=not has_fail_footer,
            summary_reason="summary_pkg_failed" if has_fail_footer else "ok",
        )

    if kind in ("vitest_json", "jest_json"):
        objs, truncated = _extract_json_objects_strict(output)
        valid_reports = 0
        summary_ok = True
        summary_reason = "ok"
        passed_sum: int | None = None
        total_sum: int | None = None
        for obj_idx, obj in enumerate(objs):
            test_results = obj.get("testResults")
            if not isinstance(test_results, list):
                continue
            has_schema_summary = isinstance(obj.get("success"), bool) or (
                type(obj.get("numTotalTests")) is int and obj["numTotalTests"] >= 0
            )
            if not has_schema_summary:
                continue
            valid_reports += 1
            if "success" in obj and obj["success"] is not True:
                if summary_ok:
                    summary_reason = "summary_success_false"
                summary_ok = False
            if "numTotalTests" in obj:
                if type(obj["numTotalTests"]) is not int:
                    if summary_ok:
                        summary_reason = "summary_invalid_total_tests"
                    summary_ok = False
                elif obj["numTotalTests"] <= 0:
                    if summary_ok:
                        summary_reason = "summary_zero_total_tests"
                    summary_ok = False
                else:
                    total_sum = (total_sum or 0) + obj["numTotalTests"]
            if "numFailedTests" in obj:
                if type(obj["numFailedTests"]) is not int or obj["numFailedTests"] < 0:
                    if summary_ok:
                        summary_reason = "summary_invalid_failed_tests"
                    summary_ok = False
                elif obj["numFailedTests"] > 0:
                    if summary_ok:
                        summary_reason = "summary_has_failed_tests"
                    summary_ok = False
            if "numFailedTestSuites" in obj:
                if type(obj["numFailedTestSuites"]) is not int or obj["numFailedTestSuites"] < 0:
                    if summary_ok:
                        summary_reason = "summary_invalid_failed_suites"
                    summary_ok = False
                elif obj["numFailedTestSuites"] > 0:
                    if summary_ok:
                        summary_reason = "summary_has_failed_suites"
                    summary_ok = False
            if "numPassedTests" in obj:
                if type(obj["numPassedTests"]) is not int or obj["numPassedTests"] < 0:
                    if summary_ok:
                        summary_reason = "summary_invalid_passed_tests"
                    summary_ok = False
                else:
                    passed_sum = (passed_sum or 0) + obj["numPassedTests"]
            if (
                "numTotalTests" in obj
                and "numPassedTests" in obj
                and type(obj["numTotalTests"]) is int
                and type(obj["numPassedTests"]) is int
                and obj["numPassedTests"] > obj["numTotalTests"]
            ):
                if summary_ok:
                    summary_reason = "summary_passed_exceeds_total"
                summary_ok = False
            for suite_idx, suite in enumerate(test_results):
                if not isinstance(suite, dict):
                    continue
                suite_name = str(suite.get("name") or "").strip()
                rel_suite = suite_name[len("/testbed/"):] if suite_name.startswith("/testbed/") else suite_name
                for assert_idx, assertion in enumerate(suite.get("assertionResults") or ()):
                    if not isinstance(assertion, dict):
                        continue
                    status_raw = str(assertion.get("status") or "").lower()
                    if status_raw == "passed":
                        mapped = "PASSED"
                    elif status_raw == "failed":
                        mapped = "FAILED"
                    elif status_raw in ("skipped", "pending", "todo", "disabled"):
                        mapped = "SKIPPED"
                    else:
                        continue
                    uid = f"{obj_idx}:{suite_idx}:{assert_idx}"
                    full_name = str(assertion.get("fullName") or "").strip()
                    title = str(assertion.get("title") or "").strip()
                    ancestors = [str(a).strip() for a in (assertion.get("ancestorTitles") or ()) if str(a).strip()]
                    joined_space = " ".join([*ancestors, title]).strip()
                    joined_gt = " > ".join([*ancestors, title]).strip()
                    joined_colon = " :: ".join([*ancestors, title]).strip()
                    for key in (full_name, joined_space, title):
                        _add(key, uid, mapped)
                    if suite_name:
                        for prefix in (suite_name, rel_suite):
                            if full_name:
                                _add(f"{prefix}::{full_name}", uid, mapped)
                                _add(f"{prefix} {full_name}", uid, mapped)
                            if joined_space:
                                _add(f"{prefix}::{joined_space}", uid, mapped)
                                _add(f"{prefix} {joined_space}", uid, mapped)
                            if joined_gt:
                                _add(f"{prefix}::{joined_gt}", uid, mapped)
                            if joined_colon:
                                _add(f"{prefix} :: {joined_colon}", uid, mapped)
        complete = valid_reports >= 1 and not truncated
        detail = "ok" if complete else ("truncated_json_report" if truncated else "missing_vitest_jest_summary")
        exact, exact_uids, amb = _finalize_key_map(key_uids, key_status)
        return ParsedTestReport(
            exact,
            amb,
            complete=complete,
            detail=detail,
            key_uids=exact_uids,
            uid_statuses=uid_statuses,
            summary_consistent=summary_ok,
            summary_reason=summary_reason,
            summary_passed_count=passed_sum,
            summary_total_count=total_sum,
        )

    if kind == "mocha_json":
        objs, truncated = _extract_json_objects_strict(output)
        valid_reports = 0
        summary_ok = True
        summary_reason = "ok"
        passed_sum: int | None = None
        total_sum: int | None = None
        for obj_idx, obj in enumerate(objs):
            stats = obj.get("stats")
            if not isinstance(stats, dict):
                continue
            if not (type(stats.get("tests")) is int and ("end" in stats or "passes" in stats)):
                continue
            if not all(isinstance(obj.get(k), list) for k in ("passes", "failures", "pending")):
                continue
            valid_reports += 1
            if stats["tests"] <= 0:
                summary_ok = False
                summary_reason = "summary_zero_total_tests"
            else:
                total_sum = (total_sum or 0) + stats["tests"]
            if "failures" in stats:
                if type(stats["failures"]) is not int or stats["failures"] < 0:
                    summary_ok = False
                    summary_reason = "summary_invalid_failed_tests"
                elif stats["failures"] > 0:
                    summary_ok = False
                    summary_reason = "summary_has_failed_tests"
            if len(obj["failures"]) > 0:
                summary_ok = False
                summary_reason = "summary_has_failed_tests"
            if "passes" in stats:
                if type(stats["passes"]) is not int or stats["passes"] < 0:
                    summary_ok = False
                    summary_reason = "summary_invalid_passed_tests"
                else:
                    passed_sum = (passed_sum or 0) + stats["passes"]
                    if stats["passes"] > stats["tests"]:
                        summary_ok = False
                        summary_reason = "summary_passed_exceeds_total"
            entry_idx = 0
            for key, mapped in (("passes", "PASSED"), ("failures", "FAILED"), ("pending", "SKIPPED")):
                for entry in obj.get(key) or ():
                    if not isinstance(entry, dict):
                        continue
                    entry_idx += 1
                    uid = f"{obj_idx}:{key}:{entry_idx}"
                    full_title = str(entry.get("fullTitle") or "").strip()
                    title = str(entry.get("title") or "").strip()
                    _add(full_title, uid, mapped)
                    _add(title, uid, mapped)
        complete = valid_reports >= 1 and not truncated
        detail = "ok" if complete else ("truncated_mocha_json" if truncated else "missing_mocha_stats")
        exact, exact_uids, amb = _finalize_key_map(key_uids, key_status)
        return ParsedTestReport(
            exact,
            amb,
            complete=complete,
            detail=detail,
            key_uids=exact_uids,
            uid_statuses=uid_statuses,
            summary_consistent=summary_ok,
            summary_reason=summary_reason,
            summary_passed_count=passed_sum,
            summary_total_count=total_sum,
        )

    if kind == "cargo_test":
        pat = re.compile(r"^test\s+(\S+)\s+\.\.\.\s+(ok|FAILED|ignored)\b")
        idx = 0
        for line in output.splitlines():
            m = pat.match(line.strip())
            if m:
                idx += 1
                mapped = {"ok": "PASSED", "FAILED": "FAILED", "ignored": "SKIPPED"}[m.group(2)]
                _add(m.group(1), f"cargo:{idx}", mapped)
        footers = re.findall(r"^test result: (ok|FAILED)\.\s+(\d+) passed;\s+(\d+) failed;", output, re.M)
        has_footer = bool(footers)
        summary_ok = True
        summary_reason = "ok"
        passed_sum = 0 if has_footer else None
        for verdict, p_cnt, f_cnt in footers:
            if verdict != "ok" or int(f_cnt) > 0:
                summary_ok = False
                summary_reason = "summary_has_failed_tests"
            assert passed_sum is not None
            passed_sum += int(p_cnt)
        exact, exact_uids, amb = _finalize_key_map(key_uids, key_status)
        return ParsedTestReport(
            exact,
            amb,
            complete=has_footer,
            detail="ok" if has_footer else "missing_cargo_footer",
            key_uids=exact_uids,
            uid_statuses=uid_statuses,
            summary_consistent=summary_ok,
            summary_reason=summary_reason,
            summary_passed_count=passed_sum,
        )

    raise ValueError(f"unsupported SWE log_parser_kind: {kind!r}")


def parse_swe_test_log(kind: str, output: str) -> dict[str, str]:
    """Convenience wrapper returning exact unambiguous {test_id: status} map."""
    return parse_swe_test_log_strict(kind, output).results


def _lookup_exact_entry(report: ParsedTestReport, target: str) -> tuple[str | None, str | None]:
    """Strictly exact lookup returning (status, execution_uid); zero fuzzy suffix matching."""
    if target in report.ambiguous_keys:
        return "AMBIGUOUS", None
    if target in report.results:
        return report.results[target], report.key_uids.get(target)
    stripped = target.strip()
    if stripped != target:
        if stripped in report.ambiguous_keys:
            return "AMBIGUOUS", None
        if stripped in report.results:
            return report.results[stripped], report.key_uids.get(stripped)
    return None, None


def _lookup_exact_status(report: ParsedTestReport, target: str) -> str | None:
    return _lookup_exact_entry(report, target)[0]


def evaluate_swe_report(
    report: ParsedTestReport,
    fail_to_pass: Sequence[str],
    pass_to_pass: Sequence[str],
    *,
    exit_code: int = 0,
) -> SWEGradeOutcome:
    """Strict fail-closed evaluation enforcing exit_code==0, summary consistency, and injective execution UIDs."""
    # P0 #2: Reject signal/crash/timeout/exec-failure exits unconditionally.
    if exit_code < 0 or exit_code == 124 or exit_code >= 126:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0, exit_code=exit_code, tests_executed=0, detail=f"abnormal_verifier_exit:{exit_code}"
            ),
            report_complete=False,
            f2p_failed_count=len(fail_to_pass),
            f2p_explicit_failed_count=0,
            p2p_failed_count=len(pass_to_pass),
        )

    if not report.complete:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0, exit_code=exit_code, tests_executed=0, detail=f"incomplete_runner_report:{report.detail}"
            ),
            report_complete=False,
            f2p_failed_count=len(fail_to_pass),
            f2p_explicit_failed_count=0,
            p2p_failed_count=len(pass_to_pass),
        )

    if not report.results and not report.ambiguous_keys:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(reward=0, exit_code=exit_code, tests_executed=0, detail="zero_tests_executed"),
            report_complete=True,
            f2p_failed_count=len(fail_to_pass),
            f2p_explicit_failed_count=0,
            p2p_failed_count=len(pass_to_pass),
        )

    if report.uid_statuses:
        passed_total = sum(1 for v in report.uid_statuses.values() if v == "PASSED")
        failed_total = sum(1 for v in report.uid_statuses.values() if v in ("FAILED", "ERROR"))
        skipped_total = sum(1 for v in report.uid_statuses.values() if v == "SKIPPED")
    elif report.key_uids:
        uid_status: dict[str, str] = {}
        for k, v in report.results.items():
            uid = report.key_uids.get(k) or f"key:{k}"
            uid_status[uid] = v
        passed_total = sum(1 for v in uid_status.values() if v == "PASSED")
        failed_total = sum(1 for v in uid_status.values() if v in ("FAILED", "ERROR"))
        skipped_total = sum(1 for v in uid_status.values() if v == "SKIPPED")
    else:
        passed_total = sum(1 for v in report.results.values() if v == "PASSED")
        failed_total = sum(1 for v in report.results.values() if v in ("FAILED", "ERROR"))
        skipped_total = sum(1 for v in report.results.values() if v == "SKIPPED")
    executed_total = passed_total + failed_total

    if executed_total == 0:
        detail = "all_tests_skipped" if skipped_total > 0 else "zero_tests_executed"
        return SWEGradeOutcome(
            result=pilot.VerifierResult(reward=0, exit_code=exit_code, tests_executed=0, detail=detail),
            report_complete=True,
            f2p_failed_count=len(fail_to_pass),
            f2p_explicit_failed_count=0,
            p2p_failed_count=len(pass_to_pass),
        )

    # P0 #3: Enforce strict injective execution UID matching across ALL expected F2P + P2P test IDs.
    ambiguous_hits: list[str] = []
    duplicate_uid_hits: list[str] = []
    matched_uids: dict[str, str] = {}
    f2p_failed = 0
    f2p_explicit_failed = 0
    for tid in fail_to_pass:
        st, uid = _lookup_exact_entry(report, tid)
        if st == "AMBIGUOUS":
            ambiguous_hits.append(tid)
            f2p_failed += 1
        elif uid is not None and uid in matched_uids:
            duplicate_uid_hits.append(tid)
            f2p_failed += 1
        else:
            if uid is not None:
                matched_uids[uid] = tid
            if st != "PASSED":
                f2p_failed += 1
                if st in ("FAILED", "ERROR"):
                    f2p_explicit_failed += 1

    p2p_failed = 0
    for tid in pass_to_pass:
        st, uid = _lookup_exact_entry(report, tid)
        if st == "AMBIGUOUS":
            ambiguous_hits.append(tid)
            p2p_failed += 1
        elif uid is not None and uid in matched_uids:
            duplicate_uid_hits.append(tid)
            p2p_failed += 1
        else:
            if uid is not None:
                matched_uids[uid] = tid
            if st != "PASSED":
                p2p_failed += 1

    if ambiguous_hits:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0,
                exit_code=exit_code,
                tests_executed=executed_total,
                detail=f"ambiguous_test_id:{ambiguous_hits[0]}",
            ),
            report_complete=True,
            f2p_failed_count=f2p_failed,
            f2p_explicit_failed_count=f2p_explicit_failed,
            p2p_failed_count=p2p_failed,
            ambiguous_ids=tuple(ambiguous_hits),
        )

    if duplicate_uid_hits:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0,
                exit_code=exit_code,
                tests_executed=executed_total,
                detail=f"duplicate_execution_match:{duplicate_uid_hits[0]}",
            ),
            report_complete=True,
            f2p_failed_count=f2p_failed,
            f2p_explicit_failed_count=f2p_explicit_failed,
            p2p_failed_count=p2p_failed,
            ambiguous_ids=tuple(duplicate_uid_hits),
        )

    if f2p_failed > 0:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0,
                exit_code=exit_code,
                tests_executed=executed_total,
                detail=f"f2p_failed:{f2p_failed}/{len(fail_to_pass)}",
            ),
            report_complete=True,
            f2p_failed_count=f2p_failed,
            f2p_explicit_failed_count=f2p_explicit_failed,
            p2p_failed_count=p2p_failed,
        )

    if p2p_failed > 0:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0,
                exit_code=exit_code,
                tests_executed=executed_total,
                detail=f"p2p_regression:{p2p_failed}/{len(pass_to_pass)}",
            ),
            report_complete=True,
            f2p_failed_count=0,
            f2p_explicit_failed_count=0,
            p2p_failed_count=p2p_failed,
        )

    # P0 #2: Strict exit_code == 0 and summary consistency required to award reward = 1.
    if exit_code != 0:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0,
                exit_code=exit_code,
                tests_executed=executed_total,
                detail=f"nonzero_verifier_exit:{exit_code}",
            ),
            report_complete=True,
            f2p_failed_count=0,
            f2p_explicit_failed_count=0,
            p2p_failed_count=0,
        )

    if not report.summary_consistent:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0,
                exit_code=exit_code,
                tests_executed=executed_total,
                detail=f"inconsistent_report_summary:{report.summary_reason}",
            ),
            report_complete=True,
            f2p_failed_count=0,
            f2p_explicit_failed_count=0,
            p2p_failed_count=0,
        )

    required_count = len(fail_to_pass) + len(pass_to_pass)
    if report.summary_passed_count is not None and report.summary_passed_count < required_count:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0,
                exit_code=exit_code,
                tests_executed=executed_total,
                detail=f"inconsistent_passed_count:{report.summary_passed_count}<{required_count}",
            ),
            report_complete=True,
            f2p_failed_count=0,
            f2p_explicit_failed_count=0,
            p2p_failed_count=0,
        )
    if report.summary_total_count is not None and report.summary_total_count < required_count:
        return SWEGradeOutcome(
            result=pilot.VerifierResult(
                reward=0,
                exit_code=exit_code,
                tests_executed=executed_total,
                detail=f"inconsistent_total_count:{report.summary_total_count}<{required_count}",
            ),
            report_complete=True,
            f2p_failed_count=0,
            f2p_explicit_failed_count=0,
            p2p_failed_count=0,
        )

    return SWEGradeOutcome(
        result=pilot.VerifierResult(
            reward=1,
            exit_code=0,
            tests_executed=executed_total,
            detail="ok",
        ),
        report_complete=True,
        f2p_failed_count=0,
        f2p_explicit_failed_count=0,
        p2p_failed_count=0,
    )


def evaluate_swe_results(
    parsed_or_report: ParsedTestReport | Mapping[str, str],
    fail_to_pass: Sequence[str],
    pass_to_pass: Sequence[str],
    *,
    exit_code: int = 0,
    report_complete: bool = True,
) -> pilot.VerifierResult:
    """Backwards-compatible wrapper returning VerifierResult."""
    if isinstance(parsed_or_report, ParsedTestReport):
        rep = parsed_or_report
    else:
        rep = ParsedTestReport(results=dict(parsed_or_report), ambiguous_keys=frozenset(), complete=report_complete)
    return evaluate_swe_report(rep, fail_to_pass, pass_to_pass, exit_code=exit_code).result


_REPORT_PATH_RE = re.compile(
    r"(?:--outputFile=|>\s*|cat\s+)(['\"]?)([A-Za-z0-9_./-]+\.(?:json|xml|log))\1"
)


def extract_report_paths(meta: SWELiveTaskMeta) -> tuple[str, ...]:
    """Extract repo-relative verifier report paths from test_cmds/print_cmds for protection & pre-clearing."""
    found: list[str] = []
    wd_prefix = meta.workdir.rstrip("/") + "/"
    for cmd in (*meta.test_cmds, *meta.print_cmds):
        for m in _REPORT_PATH_RE.finditer(cmd):
            raw_path = m.group(2).strip()
            if raw_path.startswith(wd_prefix):
                raw_path = raw_path[len(wd_prefix):]
            if raw_path.startswith("/") or ".." in raw_path.split("/"):
                continue
            norm = pilot._normalize_patch_path(raw_path)
            if norm and norm not in found:
                found.append(norm)
    return tuple(found)


def extract_print_report_paths(meta: SWELiveTaskMeta) -> tuple[str, ...]:
    """Extract repo-relative report paths consumed by print_cmds."""
    found: list[str] = []
    wd_prefix = meta.workdir.rstrip("/") + "/"
    for cmd in meta.print_cmds:
        for m in _REPORT_PATH_RE.finditer(cmd):
            raw_path = m.group(2).strip()
            if raw_path.startswith(wd_prefix):
                raw_path = raw_path[len(wd_prefix):]
            if raw_path.startswith("/") or ".." in raw_path.split("/"):
                continue
            norm = pilot._normalize_patch_path(raw_path)
            if norm and norm not in found:
                found.append(norm)
    return tuple(found)


def _extract_sealed_print_output(stdout_text: str) -> tuple[str | None, int | None]:
    """Extract stdout emitted strictly between PRINT_START_MARKER and PRINT_END_RE."""
    start = stdout_text.rfind(PRINT_START_MARKER)
    if start < 0:
        return None, None
    body_start = start + len(PRINT_START_MARKER)
    end_match = PRINT_END_RE.search(stdout_text, body_start)
    if not end_match:
        return None, None
    return stdout_text[body_start : end_match.start()], int(end_match.group(1))


def _build_swe_eval_shell(meta: SWELiveTaskMeta) -> str:
    """Build deterministic offline eval shell: fail-closed report cleanup, run, verify fresh creation, seal print."""
    parts: list[str] = [
        'for _d in /opt/miniconda3/envs/testbed/bin /opt/miniconda3/bin /opt/conda/envs/testbed/bin '
        '/opt/conda/bin /testbed/.venv/bin /usr/local/go/bin /root/.bun/bin /root/.cargo/bin; '
        'do [ -d "$_d" ] && PATH="$_d:$PATH"; done; export PATH',
    ]
    # P1 #7: Fail-closed deletion of stale report files BEFORE running test_cmds (never ignore errors).
    report_paths = extract_report_paths(meta)
    for rp in report_paths:
        q = shlex.quote(rp)
        parts.append(f"rm -f -- {q} || exit 97; [ ! -e {q} ] || exit 97")
    has_find_vitest = any("find packages" in c and "vitest-results.json" in c for c in meta.print_cmds)
    if has_find_vitest:
        parts.append(
            'if [ -d packages ]; then find packages -name vitest-results.json -delete || exit 97; '
            '[ -z "$(find packages -name vitest-results.json)" ] || exit 97; fi'
        )

    for cmd in meta.rebuild_cmds:
        parts.append(f"(\n{cmd}\n) || exit $?")

    parts.append("test_rc=0")
    for cmd in meta.test_cmds:
        parts.append(f"(\n{cmd}\n) || test_rc=$?")

    if meta.print_cmds:
        # P1 #7: Require fresh report file(s) to exist AFTER test_cmds finishes before printing.
        for prp in extract_print_report_paths(meta):
            parts.append(f"[ -f {shlex.quote(prp)} ] || exit 98")
        if has_find_vitest:
            parts.append('[ -n "$(find packages -name vitest-results.json)" ] || exit 98')
        parts.append(f"printf '\\n{PRINT_START_MARKER}\\n'")
        parts.append("print_rc=0")
        for cmd in meta.print_cmds:
            parts.append(f"(\n{cmd}\n) || print_rc=$?")
        parts.append('printf "\\n__RW_PRINT_END_RC=%d__\\n" "$print_rc"')
        parts.append('[ "$print_rc" -eq 0 ] || exit 125')

    parts.append('exit "$test_rc"')
    return "\n".join(parts)


def run_permissions_preflight(session: pilot.DockerSession, workdir: str, *, language: str = "") -> None:
    """P1 #12: Verify root workdir, nested subdir, /tmp, toolchain cache dirs, and 0644 host cp under --cap-drop=ALL."""
    probe_cmd = (
        "set -eu; "
        'p=".rw_perm_probe.$$"; '
        'printf "ok" > "$p"; test "$(cat "$p")" = "ok"; rm -f "$p"; '
        'sub=$(find . -mindepth 1 -maxdepth 2 -type d -not -path "./.git" -not -path "./.git/*" | head -n 1); '
        'if [ -n "$sub" ]; then '
        'printf "ok" > "$sub/.rw_sub_probe.$$"; test "$(cat "$sub/.rw_sub_probe.$$")" = "ok"; rm -f "$sub/.rw_sub_probe.$$"; '
        "fi; "
        'go_cache="${GOCACHE:-/tmp/rw_sol_cache/go-build}"; '
        'npm_cache="${npm_config_cache:-/tmp/rw_sol_cache/npm}"; '
        'home_dir="${HOME:-/tmp/rw_sol_home}"; '
        'for d in /tmp /tmp/rw_sol_home /tmp/rw_sol_tmp /tmp/rw_sol_cache "$go_cache" "$npm_cache" "$home_dir"; do '
        'mkdir -p "$d"; printf "ok" > "$d/.rw_probe.$$"; test "$(cat "$d/.rw_probe.$$")" = "ok"; rm -f "$d/.rw_probe.$$"; '
        "done"
    )
    if language == "go":
        probe_cmd += '; if command -v go >/dev/null 2>&1; then gc=$(go env GOCACHE); if [ -n "$gc" ]; then mkdir -p "$gc"; printf "ok" > "$gc/.rw_go_probe.$$"; rm -f "$gc/.rw_go_probe.$$"; fi; fi'
    session.exec(["/bin/sh", "-c", probe_cmd], cwd=workdir, scrub_env=False, timeout_s=30)
    with tempfile.TemporaryDirectory(prefix="cp-perm-") as tmp:
        host_probe = Path(tmp) / "host_probe.txt"
        host_probe.write_text("perm-ok", encoding="utf-8")
        host_probe.chmod(0o644)
        session.copy_in(host_probe, "/tmp/.rw_host_probe.txt", contents_only=False)
    read_back = session.exec(
        ["/bin/sh", "-c", 'test "$(cat /tmp/.rw_host_probe.txt)" = "perm-ok" && rm -f /tmp/.rw_host_probe.txt'],
        cwd="/tmp",
        scrub_env=False,
        timeout_s=20,
        check=False,
    )
    pilot.require(read_back.returncode == 0, "permissions preflight failed reading 0644 host-copied file")


def audit_workspace_contamination(session: pilot.DockerSession, workdir: str) -> list[str]:
    """P1 #8: Fail-closed contamination audit checking traversal exit codes independently of line counting."""
    audit_cmd = (
        "set -eu; "
        'count_lines() { if [ -z "$1" ]; then echo 0; else printf "%s\\n" "$1" | wc -l | tr -d " "; fi; }; '
        'commits=$(git -c safe.directory="*" rev-list --all --count) || exit 91; '
        'tags_out=$(git -c safe.directory="*" tag -l) || exit 91; '
        'remotes_out=$(git -c safe.directory="*" remote) || exit 91; '
        'branches_out=$(git -c safe.directory="*" branch -a) || exit 91; '
        'if [ -d .git/logs ]; then reflogs_out=$(find .git/logs -type f) || exit 92; else reflogs_out=""; fi; '
        'nested_out=$(find . -mindepth 2 -name .git) || exit 93; '
        'untracked_out=$(git -c safe.directory="*" ls-files --others) || exit 94; '
        'leaks_out=$(printf "%s\\n" "$untracked_out" | awk \'{ l=tolower($0); if (l != "" && l !~ /(^|\\/)node_modules\\// && (l ~ /\\.(patch|diff)$/ || l ~ /(solution|gold|test_patch)/)) print }\'); '
        'ext_leaks=0; '
        'for d in /tmp /root; do '
        'if [ -d "$d" ]; then '
        'ext_out=$(find "$d" -mindepth 1 -maxdepth 4 -not -path "/tmp/rw_sol_*" '
        '\\( -name ".git" -o -iname "*.patch" -o -iname "*.diff" -o -iname "*solution*" -o -iname "*gold*" -o -iname "*test_patch*" \\)) || exit 95; '
        'c=$(count_lines "$ext_out"); '
        'ext_leaks=$((ext_leaks + c)); '
        'fi; done; '
        'echo "COMMITS=$commits"; '
        'echo "TAGS=$(count_lines "$tags_out")"; '
        'echo "REMOTES=$(count_lines "$remotes_out")"; '
        'echo "BRANCHES=$(count_lines "$branches_out")"; '
        'echo "REFLOGS=$(count_lines "$reflogs_out")"; '
        'echo "NESTED_GIT=$(count_lines "$nested_out")"; '
        'echo "WORKSPACE_LEAKS=$(count_lines "$leaks_out")"; '
        'echo "EXTERNAL_LEAKS=$ext_leaks"'
    )
    proc = session.exec(["/bin/sh", "-c", audit_cmd], cwd=workdir, scrub_env=False, timeout_s=60, check=False)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip()[:160]
        return [f"contamination_scan_failed:rc={proc.returncode}:{err}"]
    out = proc.stdout.decode("utf-8", "replace")
    kv: dict[str, int] = {}
    for line in out.splitlines():
        if "=" in line:
            k, v = line.strip().split("=", 1)
            if v.isdigit():
                kv[k] = int(v)
    issues: list[str] = []
    required_keys = (
        "COMMITS",
        "TAGS",
        "REMOTES",
        "BRANCHES",
        "REFLOGS",
        "NESTED_GIT",
        "WORKSPACE_LEAKS",
        "EXTERNAL_LEAKS",
    )
    missing = [k for k in required_keys if k not in kv]
    if missing:
        return [f"contamination_scan_incomplete:missing={','.join(missing)}"]
    if kv["COMMITS"] != 1:
        issues.append(f"commit_count={kv['COMMITS']}")
    if kv["TAGS"] != 0:
        issues.append(f"tags={kv['TAGS']}")
    if kv["REMOTES"] != 0:
        issues.append(f"remotes={kv['REMOTES']}")
    if kv["BRANCHES"] != 1:
        issues.append(f"branches={kv['BRANCHES']}")
    if kv["REFLOGS"] != 0:
        issues.append(f"reflogs={kv['REFLOGS']}")
    if kv["NESTED_GIT"] != 0:
        issues.append(f"nested_git={kv['NESTED_GIT']}")
    if kv["WORKSPACE_LEAKS"] != 0:
        issues.append(f"workspace_leaks={kv['WORKSPACE_LEAKS']}")
    if kv["EXTERNAL_LEAKS"] != 0:
        issues.append(f"external_leaks={kv['EXTERNAL_LEAKS']}")
    return issues


class SWELiveAdapter:
    """BenchmarkAdapter for contamination-resistant real-repo multi-language SWE tasks."""

    name = "swe_live"
    version = "2.0"

    def __init__(
        self,
        manifest_path: Path = DEFAULT_MANIFEST_PATH,
        cache_dir: Path = Path("/tmp/rw-swe-live-cache"),
        *,
        proxy: str | None = None,
        cutoff_created_at: str = DEFAULT_CUTOFF_DATE,
        require_admitted: bool = True,
        offline: bool = False,
    ):
        self.manifest_path = manifest_path
        self.cache_dir = cache_dir
        self.proxy = proxy if proxy is not None else os.environ.get("HTTPS_PROXY", DEFAULT_PROXY)
        self.cutoff_created_at = cutoff_created_at
        self.require_admitted = require_admitted
        self.offline = offline
        self.loader = OciRegistryLoader(proxy=self.proxy)
        self._meta_by_id: dict[str, SWELiveTaskMeta] = {}
        self._payload_by_id: dict[str, SWELiveRowPayload] = {}
        self._loaded_tags: dict[str, tuple[str, str]] = {}
        self._loaded_config_digests: dict[str, str] = {}
        self._loaded_manifest_digests: dict[str, str] = {}

    def load_tasks(
        self,
        *,
        languages: Sequence[str] | None = None,
        task_ids: Sequence[str] | None = None,
    ) -> list[pilot.TaskSpec]:
        _, metas = load_swe_manifest(
            self.manifest_path,
            cutoff_created_at=self.cutoff_created_at,
            languages=languages,
            task_ids=task_ids,
            require_admitted=self.require_admitted,
        )
        tasks: list[pilot.TaskSpec] = []
        for meta in metas:
            payload = materialize_row_payload(meta, self.cache_dir, proxy=self.proxy, offline=self.offline)
            self._meta_by_id[meta.instance_id] = meta
            self._payload_by_id[meta.instance_id] = payload
            test_patch_paths = tuple(sorted(pilot.extract_patch_paths(payload.test_patch.encode("utf-8"))))
            report_paths = extract_report_paths(meta)
            literal_protected = tuple(dict.fromkeys((*test_patch_paths, *report_paths)))
            glob_list = ["reports/**", "test-results/**"] if meta.print_cmds else []
            if any("find " in c and "vitest-results.json" in c for c in meta.print_cmds):
                glob_list.append("**/vitest-results.json")
            glob_protected = tuple(glob_list)
            delivered_prompt = (
                payload.problem_statement.rstrip()
                + "\n\nFix the issue in the repository source files only. "
                + "Do not modify or add test files (evaluation tests are applied separately during grading)."
            )
            tasks.append(
                pilot.TaskSpec(
                    id=meta.instance_id,
                    benchmark=self.name,
                    language=meta.language,
                    prompt=delivered_prompt,
                    prompt_sha256=broker.digest(delivered_prompt.encode("utf-8")),
                    image=meta.verified_image_id or meta.oci_manifest_digest,
                    workdir=meta.workdir,
                    cpus=2,
                    memory_mb=4096,
                    pids_limit=512,
                    wall_limit_s=DEFAULT_WALL_LIMIT_S,
                    cmd_limit_s=pilot.CMD_LIMIT_S,
                    verifier_limit_s=DEFAULT_VERIFIER_TIMEOUT_S,
                    verify_cmd=" ; ".join(meta.test_cmds),
                    eval_cmd=" ; ".join((*meta.rebuild_cmds, *meta.test_cmds, *meta.print_cmds)),
                    fixture_dir=None,
                    heldout_dir=None,
                    protected_test_globs=glob_protected,
                    protected_literal_paths=literal_protected,
                    metadata={
                        "dataset": meta.dataset,
                        "dataset_revision": meta.dataset_revision,
                        "split": meta.split,
                        "repo": meta.repo,
                        "base_commit": meta.base_commit,
                        "created_at": meta.created_at,
                        "image_name": meta.image_name,
                        "oci_manifest_digest": meta.oci_manifest_digest,
                        "verified_image_id": meta.verified_image_id,
                        "compressed_bytes": meta.compressed_bytes,
                        "log_parser_kind": meta.log_parser_kind,
                    },
                )
            )
        return tasks

    def get_meta(self, task_id: str) -> SWELiveTaskMeta:
        return self._meta_by_id[task_id]

    def get_payload(self, task_id: str) -> SWELiveRowPayload:
        return self._payload_by_id[task_id]

    def ensure_task_image_loaded(self, task: pilot.TaskSpec) -> pilot.TaskSpec:
        """Pull task OCI image via proxy and bind returned TaskSpec strictly to verified image ID."""
        meta = self._meta_by_id[task.id]
        expected_cfg = meta.verified_config_digest or None
        expected_img = meta.verified_image_id or None
        if self.require_admitted:
            pilot.require(
                expected_img is not None and OCI_DIGEST_RE.fullmatch(expected_img) is not None,
                f"paid swe-live task {task.id} missing verified_image_id",
            )
            pilot.require(
                expected_cfg is not None and OCI_DIGEST_RE.fullmatch(expected_cfg) is not None,
                f"paid swe-live task {task.id} missing verified_config_digest",
            )
        local_tag = harness_tag_for_digest(meta.oci_manifest_digest)
        tag, image_id = self.loader.pull_and_load(
            meta.image_name,
            expected_manifest_digest=meta.oci_manifest_digest,
            expected_config_digest=expected_cfg,
            expected_image_id=expected_img,
            local_tag=local_tag,
        )
        if expected_img is not None:
            pilot.require(image_id == expected_img, f"image ID drift for {task.id}: {image_id} != {expected_img}")
        self._loaded_tags[task.id] = (tag, image_id)
        self._loaded_config_digests[task.id] = self.loader._verified_config_digests.get(tag, expected_cfg or image_id)
        self._loaded_manifest_digests[task.id] = self.loader._resolved_manifest_digests.get(tag, meta.oci_manifest_digest)
        return pilot.TaskSpec(
            id=task.id,
            benchmark=task.benchmark,
            language=task.language,
            prompt=task.prompt,
            prompt_sha256=task.prompt_sha256,
            image=image_id,
            workdir=task.workdir,
            cpus=task.cpus,
            memory_mb=task.memory_mb,
            pids_limit=task.pids_limit,
            wall_limit_s=task.wall_limit_s,
            cmd_limit_s=task.cmd_limit_s,
            verifier_limit_s=task.verifier_limit_s,
            verify_cmd=task.verify_cmd,
            eval_cmd=task.eval_cmd,
            fixture_dir=task.fixture_dir,
            heldout_dir=task.heldout_dir,
            protected_test_globs=task.protected_test_globs,
            protected_literal_paths=task.protected_literal_paths,
            editable_protected_paths=task.editable_protected_paths,
            metadata=task.metadata,
        )

    def release_task_image(self, task_id: str) -> None:
        loaded = self._loaded_tags.pop(task_id, None)
        if loaded is not None:
            tag, _ = loaded
            self.loader.release_image(tag)

    def prepare_workspace(self, task: pilot.TaskSpec, session: pilot.DockerSession) -> pilot.WorkspaceState:
        """Reset repo to base_commit, truncate all git history/nested .git, and emit clean 2-line SHA output."""
        meta = self._meta_by_id[task.id]
        if self.require_admitted:
            pilot.require(
                task.image == meta.verified_image_id,
                f"solve image mismatch for {task.id}: {task.image} != {meta.verified_image_id}",
            )
        # P1 #8: Redirect all mutating/diagnostic commands away from stdout; strip nested .git & reflogs.
        # Preserve any active container mountpoints inside workdir (e.g. Dockerfile VOLUME /testbed/mnt_tmp)
        # in .git/info/exclude so `git clean -fd` never fails with EBUSY and git diff stays clean.
        prep_cmd = (
            "set -eu; "
            'wd=$(pwd -P); '
            'if [ -r /proc/mounts ]; then '
            'mkdir -p .git/info; '
            'awk -v p="$wd/" \'index($2, p) == 1 { print substr($2, length(p) + 1) "/" }\' /proc/mounts >> .git/info/exclude; '
            'fi; '
            f'git -c safe.directory="*" checkout -f "{meta.base_commit}" >/dev/null 2>&1; '
            'git -c safe.directory="*" clean -fd >/dev/null 2>&1; '
            f'test "$(git -c safe.directory="*" rev-parse HEAD)" = "{meta.base_commit}"; '
            'excl=""; if [ -f .git/info/exclude ]; then excl=$(cat .git/info/exclude); fi; '
            "find . -mindepth 2 -name .git -exec rm -rf {} + >/dev/null 2>&1 || true; "
            "rm -rf .git; "
            "git init -q >/dev/null 2>&1; "
            'if [ -n "$excl" ]; then mkdir -p .git/info; printf "%s\\n" "$excl" > .git/info/exclude; fi; '
            "git config user.name bench >/dev/null 2>&1; "
            "git config user.email bench@localhost >/dev/null 2>&1; "
            'git -c safe.directory="*" add -A >/dev/null 2>&1; '
            'git -c safe.directory="*" commit -qm base --allow-empty >/dev/null 2>&1; '
            "rm -rf .git/logs; "
            'git -c safe.directory="*" rev-parse HEAD; '
            'git -c safe.directory="*" rev-parse \'HEAD^{tree}\''
        )
        proc = session.exec(["/bin/sh", "-c", prep_cmd], cwd=task.workdir, scrub_env=False, timeout_s=120, check=False)
        if proc.returncode != 0:
            err = proc.stderr.decode("utf-8", "replace").strip()[:300]
            raise RuntimeError(f"prepare_workspace failed (rc={proc.returncode}): {err}")
        out = proc.stdout.decode("utf-8")
        lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
        pilot.require(len(lines) == 2 and all(re.fullmatch(r"[0-9a-f]{40}", ln) for ln in lines), "invalid swe git base")
        return pilot.WorkspaceState(task_id=task.id, workdir=task.workdir, base_commit=lines[0], base_tree=lines[1])

    def collect_artifact(
        self, task: pilot.TaskSpec, state: pilot.WorkspaceState, session: pilot.DockerSession, out_dir: Path
    ) -> pilot.PatchArtifact:
        return pilot._extract_git_patch(session, state, out_dir)

    def verifier_plan(self, task: pilot.TaskSpec, artifact: pilot.PatchArtifact) -> pilot.VerifierPlan:
        meta = self._meta_by_id[task.id]
        return pilot.VerifierPlan(
            mode="in_image_cmd",
            verifier_image=task.image,
            workdir=task.workdir,
            command=("/bin/sh", "-lc", _build_swe_eval_shell(meta)),
            timeout_s=task.verifier_limit_s,
            tests_sha256=meta.test_patch_sha256,
            base_dir=self.cache_dir,
            base_dir_sha256=meta.test_patch_sha256,
            overlay_dir=None,
            protected_test_globs=task.protected_test_globs,
            protected_literal_paths=task.protected_literal_paths,
            editable_protected_paths=task.editable_protected_paths,
        )

    def grade_patch_in_fresh_container(
        self,
        task: pilot.TaskSpec,
        artifact: pilot.PatchArtifact,
        out_dir: Path,
        *,
        replay_index: int = 0,
        allow_empty: bool = False,
        skip_protected_check: bool = False,
        timeout_s: int | None = None,
    ) -> dict[str, object]:
        meta = self._meta_by_id[task.id]
        payload = self._payload_by_id[task.id]
        if self.require_admitted:
            pilot.require(
                task.image == meta.verified_image_id,
                f"grade image mismatch for {task.id}: {task.image} != {meta.verified_image_id}",
            )
        dest = out_dir / "grades" / str(replay_index)
        dest.mkdir(parents=True, exist_ok=True)
        started = time.monotonic()

        def _fail(
            detail: str,
            exit_code: int = 1,
            *,
            violations: Sequence[str] = (),
            test_patch_applied: bool = False,
        ) -> dict[str, object]:
            elapsed_ms = max(1, round((time.monotonic() - started) * 1000))
            rec: dict[str, object] = {
                "task_id": task.id,
                "replay_index": replay_index,
                "reward": 0,
                "exit_code": exit_code,
                "tests_executed": 0,
                "detail": detail,
                "violations": list(violations),
                "test_patch_applied": test_patch_applied,
                "report_complete": False,
                "f2p_failed_count": len(meta.fail_to_pass),
                "f2p_explicit_failed_count": 0,
                "p2p_failed_count": len(meta.pass_to_pass),
                "patch_sha256": artifact.patch_sha256,
                "tests_sha256": meta.test_patch_sha256,
                "verifier_image": task.image,
                "network": "none",
                "elapsed_ms": elapsed_ms,
            }
            pilot.save_json(dest / "receipt.json", rec)
            return rec

        if not artifact.patch_bytes and not allow_empty:
            return _fail("empty_patch")

        if artifact.patch_bytes and not skip_protected_check:
            violations = pilot.find_protected_patch_violations(
                artifact.patch_bytes,
                task.protected_test_globs,
                protected_literal_paths=task.protected_literal_paths,
                allowed_paths=task.editable_protected_paths,
            )
            if violations:
                return _fail("protected_path_violation", exit_code=1, violations=violations)

        plan = self.verifier_plan(task, artifact)
        eff_timeout = min(timeout_s, plan.timeout_s) if timeout_s is not None else plan.timeout_s
        with pilot.open_grade_session(task, plan) as session:
            reset_cmd = (
                "set -eu; "
                'wd=$(pwd -P); '
                'if [ -r /proc/mounts ]; then '
                'mkdir -p .git/info; '
                'awk -v p="$wd/" \'index($2, p) == 1 { print substr($2, length(p) + 1) "/" }\' /proc/mounts >> .git/info/exclude; '
                'fi; '
                f'git -c safe.directory="*" checkout -f "{meta.base_commit}" >/dev/null 2>&1; '
                'git -c safe.directory="*" clean -fd >/dev/null 2>&1; '
                f'test "$(git -c safe.directory="*" rev-parse HEAD)" = "{meta.base_commit}"'
            )
            session.exec(["/bin/sh", "-c", reset_cmd], cwd=task.workdir, scrub_env=False, timeout_s=120)

            with tempfile.TemporaryDirectory(prefix="cp-swe-grade-") as tmp:
                if artifact.patch_bytes:
                    model_patch_host = Path(tmp) / "model.patch"
                    model_patch_host.write_bytes(artifact.patch_bytes)
                    model_patch_host.chmod(0o644)
                    session.copy_in(model_patch_host, "/tmp/model.patch", contents_only=False)
                    ap = session.exec(
                        ["git", "-c", "safe.directory=*", "apply", "--binary", "--whitespace=nowarn", "/tmp/model.patch"],
                        cwd=task.workdir,
                        scrub_env=False,
                        timeout_s=60,
                        check=False,
                    )
                    if ap.returncode != 0:
                        (dest / "verifier.log").write_bytes(ap.stdout + ap.stderr)
                        return _fail("patch_apply_failed", exit_code=ap.returncode)

                    # P1 #6: Fail-closed post-apply git status check BEFORE applying test_patch.
                    if not skip_protected_check:
                        post_violations = pilot.check_post_apply_protected_status(
                            session,
                            task.workdir,
                            protected_globs=task.protected_test_globs,
                            protected_literal_paths=task.protected_literal_paths,
                            allowed_paths=task.editable_protected_paths,
                        )
                        if post_violations:
                            return _fail("post_apply_protected_violation", exit_code=1, violations=post_violations)

                test_patch_host = Path(tmp) / "test.patch"
                test_patch_host.write_bytes(payload.test_patch.encode("utf-8"))
                test_patch_host.chmod(0o644)
                session.copy_in(test_patch_host, "/tmp/test.patch", contents_only=False)
                tp = session.exec(
                    ["git", "-c", "safe.directory=*", "apply", "--binary", "--whitespace=nowarn", "/tmp/test.patch"],
                    cwd=task.workdir,
                    scrub_env=False,
                    timeout_s=60,
                    check=False,
                )
                if tp.returncode != 0:
                    (dest / "verifier.log").write_bytes(tp.stdout + tp.stderr)
                    return _fail("test_patch_apply_failed", exit_code=tp.returncode, test_patch_applied=False)

            try:
                proc = session.exec(
                    plan.command,
                    cwd=task.workdir,
                    scrub_env=False,
                    timeout_s=eff_timeout,
                    check=False,
                )
                exit_code = proc.returncode
                stdout_b, stderr_b = proc.stdout, proc.stderr
                log_bytes = stdout_b + b"\n" + stderr_b
            except subprocess.TimeoutExpired as exc:
                exit_code = 124
                stdout_b, stderr_b = exc.stdout or b"", exc.stderr or b""
                log_bytes = stdout_b + b"\n" + stderr_b

            (dest / "verifier.log").write_bytes(log_bytes)
            if exit_code == 124:
                return _fail("verifier_timeout", exit_code=124, test_patch_applied=True)
            if exit_code == 97:
                return _fail("stale_report_cleanup_failed", exit_code=97, test_patch_applied=True)
            if exit_code == 98:
                return _fail("report_not_created", exit_code=98, test_patch_applied=True)

            # P1 #7: Enforce print_cmds provenance & exit code when report printing is used.
            if meta.print_cmds:
                sealed_body, print_rc = _extract_sealed_print_output(stdout_b.decode("utf-8", "replace"))
                if sealed_body is None or print_rc is None:
                    return _fail("print_cmd_missing_markers", exit_code=exit_code, test_patch_applied=True)
                if print_rc != 0:
                    return _fail(f"print_cmd_failed:{print_rc}", exit_code=exit_code, test_patch_applied=True)
                if not sealed_body.strip():
                    return _fail("empty_report_output", exit_code=exit_code, test_patch_applied=True)
                parse_input = sealed_body
            else:
                parse_input = log_bytes.decode("utf-8", "replace")

            parsed = parse_swe_test_log_strict(meta.log_parser_kind, parse_input)
            outcome = evaluate_swe_report(parsed, meta.fail_to_pass, meta.pass_to_pass, exit_code=exit_code)

        elapsed_ms = max(1, round((time.monotonic() - started) * 1000))
        receipt = {
            "task_id": task.id,
            "replay_index": replay_index,
            "reward": outcome.result.reward,
            "exit_code": outcome.result.exit_code,
            "tests_executed": outcome.result.tests_executed,
            "detail": outcome.result.detail,
            "violations": [],
            "test_patch_applied": True,
            "report_complete": outcome.report_complete,
            "f2p_failed_count": outcome.f2p_failed_count,
            "f2p_explicit_failed_count": outcome.f2p_explicit_failed_count,
            "p2p_failed_count": outcome.p2p_failed_count,
            "patch_sha256": artifact.patch_sha256,
            "tests_sha256": meta.test_patch_sha256,
            "verifier_image": task.image,
            "network": "none",
            "elapsed_ms": elapsed_ms,
        }
        pilot.save_json(dest / "receipt.json", receipt)
        return receipt

    def double_replay_grade(
        self, task: pilot.TaskSpec, artifact: pilot.PatchArtifact, out_dir: Path
    ) -> tuple[int, bool, list[dict[str, object]]]:
        r0 = self.grade_patch_in_fresh_container(task, artifact, out_dir, replay_index=0)
        r1 = self.grade_patch_in_fresh_container(task, artifact, out_dir, replay_index=1)
        matched = all(
            r0[k] == r1[k]
            for k in (
                "reward",
                "exit_code",
                "tests_executed",
                "report_complete",
                "patch_sha256",
                "tests_sha256",
                "verifier_image",
            )
        )
        return int(r0["reward"]) if matched else 0, matched, [r0, r1]


def admit_gold_smoke(
    adapter: SWELiveAdapter,
    *,
    languages: Sequence[str] | None = None,
    task_ids: Sequence[str] | None = None,
    out_dir: Path,
    admitted_out: Path,
    timeout_s: int = DEFAULT_ADMIT_TIMEOUT_S,
) -> dict[str, Any]:
    """Zero-LLM admission gate: preflight + contamination audit + strict negative & gold controls + immediate rmi."""
    out_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    base_doc = pilot.read_json(adapter.manifest_path)
    tasks = adapter.load_tasks(languages=languages, task_ids=task_ids)

    admitted_rows: list[dict[str, Any]] = []
    rejected_rows: list[dict[str, Any]] = []

    for task in tasks:
        meta = adapter.get_meta(task.id)
        payload = adapter.get_payload(task.id)
        task_dir = out_dir / task.id
        task_dir.mkdir(parents=True, exist_ok=True)
        pilot.disk_guard()
        loaded_task: pilot.TaskSpec | None = None
        effective_limit = min(timeout_s, task.verifier_limit_s)
        try:
            loaded_task = adapter.ensure_task_image_loaded(task)

            # P1 #12 + P1 #8: Run permissions preflight + workspace git contamination audit inside --cap-drop=ALL.
            preflight_plan = adapter.verifier_plan(
                loaded_task,
                pilot.PatchArtifact(b"", broker.digest(b""), meta.base_commit, meta.base_commit),
            )
            with pilot.open_grade_session(loaded_task, preflight_plan) as pre_session:
                run_permissions_preflight(pre_session, loaded_task.workdir, language=meta.language)
                adapter.prepare_workspace(loaded_task, pre_session)
                contam_issues = audit_workspace_contamination(pre_session, loaded_task.workdir)
                if contam_issues:
                    rejected_rows.append({
                        "instance_id": task.id,
                        "reason": "contamination_audit_failed:" + ",".join(contam_issues),
                    })
                    continue

            # P0 #4: Strict negative control (empty patch MUST apply test_patch cleanly, complete tests,
            # fail >=1 F2P test explicitly, preserve 100% P2P, reward == 0, within effective_limit).
            empty_art = pilot.PatchArtifact(
                patch_bytes=b"",
                patch_sha256=broker.digest(b""),
                base_commit=meta.base_commit,
                base_tree=meta.base_commit,
            )
            t0 = time.monotonic()
            empty_rec = adapter.grade_patch_in_fresh_container(
                loaded_task,
                empty_art,
                task_dir / "empty",
                replay_index=0,
                allow_empty=True,
                skip_protected_check=True,
                timeout_s=effective_limit,
            )
            empty_elapsed = max(0.001, round(time.monotonic() - t0, 3))

            neg_exit = int(empty_rec.get("exit_code", -1))
            neg_clean_exit = 0 <= neg_exit < 126 and neg_exit != 124
            neg_valid = (
                int(empty_rec.get("reward", -1)) == 0
                and empty_rec.get("test_patch_applied") is True
                and empty_rec.get("report_complete") is True
                and neg_clean_exit
                and int(empty_rec.get("tests_executed", 0)) >= 1
                and int(empty_rec.get("f2p_explicit_failed_count", 0)) >= 1
                and int(empty_rec.get("p2p_failed_count", -1)) == 0
                and empty_elapsed <= effective_limit
            )
            if not neg_valid:
                if int(empty_rec.get("reward", 0)) == 1:
                    neg_reason = "empty_patch_passed"
                elif empty_rec.get("test_patch_applied") is not True:
                    neg_reason = f"empty_{empty_rec.get('detail', 'test_patch_failed')}"
                elif empty_rec.get("report_complete") is not True or not neg_clean_exit:
                    neg_reason = f"empty_crashed_or_incomplete:{empty_rec.get('detail')}"
                elif int(empty_rec.get("p2p_failed_count", 0)) > 0:
                    neg_reason = f"empty_p2p_failed:{empty_rec.get('p2p_failed_count')}"
                elif int(empty_rec.get("f2p_explicit_failed_count", 0)) < 1:
                    neg_reason = f"empty_no_explicit_f2p_failure:{empty_rec.get('detail')}"
                else:
                    neg_reason = f"empty_timeout_or_invalid:{empty_rec.get('detail')}"
                rejected_rows.append({
                    "instance_id": task.id,
                    "reason": neg_reason,
                    "empty_elapsed_s": empty_elapsed,
                })
                continue

            # P0 #4: Positive gold control with 2x independent replays (catches flaky upstream tests before LLM spend).
            gold_bytes = payload.gold_patch.encode("utf-8")
            gold_art = pilot.PatchArtifact(
                patch_bytes=gold_bytes,
                patch_sha256=broker.digest(gold_bytes),
                base_commit=meta.base_commit,
                base_tree=meta.base_commit,
            )
            gold_runs: list[tuple[dict[str, Any], float]] = []
            gold_fail_reason: str | None = None
            for replay_idx in (0, 1):
                t_gold = time.monotonic()
                rec = adapter.grade_patch_in_fresh_container(
                    loaded_task,
                    gold_art,
                    task_dir / f"gold_{replay_idx}",
                    replay_index=replay_idx,
                    allow_empty=False,
                    skip_protected_check=True,
                    timeout_s=effective_limit,
                )
                elapsed_s = max(0.001, round(time.monotonic() - t_gold, 3))
                valid_run = (
                    int(rec.get("reward", 0)) == 1
                    and rec.get("test_patch_applied") is True
                    and rec.get("report_complete") is True
                    and int(rec.get("exit_code", -1)) == 0
                    and int(rec.get("tests_executed", 0)) >= 1
                    and int(rec.get("f2p_failed_count", -1)) == 0
                    and int(rec.get("p2p_failed_count", -1)) == 0
                    and elapsed_s <= effective_limit
                )
                gold_runs.append((rec, elapsed_s))
                if not valid_run:
                    prefix = "gold" if replay_idx == 0 else "gold_flaky_replay1"
                    gold_fail_reason = f"{prefix}_{rec.get('detail')}:rc={rec.get('exit_code')}"
                    break

            if gold_fail_reason is not None:
                rejected_rows.append({
                    "instance_id": task.id,
                    "reason": gold_fail_reason,
                    "gold_elapsed_s": gold_runs[-1][1],
                })
                continue

            (gold_rec, gold_elapsed), (gold_rec_1, gold_elapsed_1) = gold_runs
            if int(gold_rec["tests_executed"]) != int(gold_rec_1["tests_executed"]):
                rejected_rows.append({
                    "instance_id": task.id,
                    "reason": (
                        f"gold_replay_count_mismatch:"
                        f"{gold_rec['tests_executed']}!={gold_rec_1['tests_executed']}"
                    ),
                    "gold_elapsed_s": max(gold_elapsed, gold_elapsed_1),
                })
                continue

            neg_elapsed_ms = int(empty_rec.get("elapsed_ms") or max(1, round(empty_elapsed * 1000)))
            pos_elapsed_ms = int(gold_rec.get("elapsed_ms") or max(1, round(gold_elapsed * 1000)))
            pos1_elapsed_ms = int(gold_rec_1.get("elapsed_ms") or max(1, round(gold_elapsed_1 * 1000)))
            raw_entry = next(r for r in base_doc["tasks"] if r["instance_id"] == task.id)
            verified_cfg = adapter._loaded_config_digests.get(task.id, loaded_task.image)
            resolved_manifest = adapter._loaded_manifest_digests.get(task.id, meta.oci_manifest_digest)
            admitted_rows.append({
                **raw_entry,
                "admitted": True,
                "verified_image_id": loaded_task.image,
                "verified_config_digest": verified_cfg,
                "empty_elapsed_s": empty_elapsed,
                "gold_elapsed_s": gold_elapsed,
                "gold_replay1_elapsed_s": gold_elapsed_1,
                "admitted_tests_executed": gold_rec["tests_executed"],
                "admission_receipt": {
                    "admission_format_version": 2,
                    "task_id": task.id,
                    "verifier_image": loaded_task.image,
                    "verified_config_digest": verified_cfg,
                    "oci_manifest_digest": meta.oci_manifest_digest,
                    "resolved_manifest_digest": resolved_manifest,
                    "tests_sha256": meta.test_patch_sha256,
                    "prompt_sha256": meta.prompt_sha256,
                    "gold_patch_sha256": meta.gold_patch_sha256,
                    "test_patch_sha256": meta.test_patch_sha256,
                    "verifier_limit_s": effective_limit,
                    "resolved_dataset_revision": payload.dataset_revision,
                    "permissions_preflight_ok": True,
                    "contamination_audit_ok": True,
                    "negative_control": {
                        "task_id": task.id,
                        "verifier_image": loaded_task.image,
                        "tests_sha256": meta.test_patch_sha256,
                        "reward": 0,
                        "exit_code": neg_exit,
                        "test_patch_applied": True,
                        "report_complete": True,
                        "tests_executed": int(empty_rec["tests_executed"]),
                        "f2p_failed_count": int(empty_rec["f2p_failed_count"]),
                        "f2p_explicit_failed_count": int(empty_rec["f2p_explicit_failed_count"]),
                        "p2p_failed_count": 0,
                        "elapsed_ms": neg_elapsed_ms,
                        "elapsed_s": empty_elapsed,
                        "detail": str(empty_rec["detail"]),
                    },
                    "positive_control": {
                        "task_id": task.id,
                        "verifier_image": loaded_task.image,
                        "tests_sha256": meta.test_patch_sha256,
                        "reward": 1,
                        "exit_code": 0,
                        "test_patch_applied": True,
                        "report_complete": True,
                        "tests_executed": int(gold_rec["tests_executed"]),
                        "f2p_failed_count": 0,
                        "p2p_failed_count": 0,
                        "elapsed_ms": pos_elapsed_ms,
                        "elapsed_s": gold_elapsed,
                        "detail": str(gold_rec["detail"]),
                    },
                    "positive_control_replay": {
                        "task_id": task.id,
                        "verifier_image": loaded_task.image,
                        "tests_sha256": meta.test_patch_sha256,
                        "reward": 1,
                        "exit_code": 0,
                        "test_patch_applied": True,
                        "report_complete": True,
                        "tests_executed": int(gold_rec_1["tests_executed"]),
                        "f2p_failed_count": 0,
                        "p2p_failed_count": 0,
                        "elapsed_ms": pos1_elapsed_ms,
                        "elapsed_s": gold_elapsed_1,
                        "detail": str(gold_rec_1["detail"]),
                    },
                },
            })
        except Exception as exc:
            rejected_rows.append({"instance_id": task.id, "reason": f"infra:{type(exc).__name__}:{exc}"})
        finally:
            if loaded_task is not None:
                adapter.release_task_image(task.id)

    admitted_manifest = {
        **{k: v for k, v in base_doc.items() if k != "tasks"},
        "admission_format_version": 2,
        "admitted_at": broker.now(),
        "admit_timeout_s": timeout_s,
        "total_admitted": len(admitted_rows),
        "total_rejected": len(rejected_rows),
        "language_counts": {
            lang: sum(1 for r in admitted_rows if r["language"] == lang)
            for lang in sorted({r["language"] for r in admitted_rows})
        },
        "tasks": admitted_rows,
        "rejected": rejected_rows,
    }
    pilot.save_json(admitted_out, admitted_manifest)
    return admitted_manifest
