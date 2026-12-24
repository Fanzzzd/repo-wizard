"""Docker-backed Phase 1 coding pilot supervisor.

Reuses bench/swe_race/{broker.py,uds_bridge.py} directly without copying broker
logic. Every arm runs in a fresh disposable --network=none container with
identical outer resource limits, and grading runs strictly on an extracted
PatchArtifact inside two independent pristine containers (double replay).
"""

from __future__ import annotations

import argparse
import contextlib
import fnmatch
import hashlib
import json
import os
import re
import selectors
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Callable, Literal, Mapping, Protocol, Sequence

if __name__ == "__main__":
    sys.dont_write_bytecode = True

HERE = Path(__file__).resolve().parent
BENCH_DIR = HERE.parent
SWE_RACE_DIR = BENCH_DIR / "swe_race"
if str(SWE_RACE_DIR) not in sys.path:
    sys.path.insert(0, str(SWE_RACE_DIR))
import broker  # noqa: E402
import uds_bridge  # noqa: E402

if __package__:
    from . import scorer
else:
    if str(HERE) not in sys.path:
        sys.path.insert(0, str(HERE))
    import scorer

DEFAULT_IMAGE = "rw-coding-pilot:v1"
MODEL = "gpt-6.3-astra"
EFFORT = "medium"
PROVIDER = "cliproxyapi"
ENDPOINT_ID = "http://127.0.0.1:8317/v1"
SECONDS = 600
CMD_LIMIT_S = 300
VERIFIER_LIMIT_S = 180
SETUP_TIMEOUT_S = 60
MAX_PATCH_BYTES = 32 * 1024 * 1024
MIN_FREE_DISK_BYTES = 12 * 2**30
HELPER_NAME = "rw-guest-helper"
HELPER_PATH = "/opt/rw-transport/" + HELPER_NAME
RESULT_PATH = "/tmp/rw_sol_tmp/rw_result.json"
HOME_DIR = "/tmp/rw_sol_home"
IMAGE_DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}")
LOG_LOCK = threading.Lock()
GRADE_LOCK = threading.Lock()

SOLVER_ENV = {
    "HOME": HOME_DIR,
    "CODEX_HOME": HOME_DIR + "/.codex",
    "XDG_CONFIG_HOME": "/tmp/rw_sol_xdg",
    "XDG_DATA_HOME": "/tmp/rw_sol_data",
    "XDG_CACHE_HOME": "/tmp/rw_sol_cache",
    "XDG_STATE_HOME": HOME_DIR + "/state",
    "XDG_RUNTIME_DIR": HOME_DIR + "/run",
    "TMPDIR": "/tmp/rw_sol_tmp",
}

UNSET_ENV = (
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "FTP_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy",
    "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL",
    "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
    "CLIPROXYAPI_API_KEY",
)

# Fail-closed protected test, verifier/runner config, and local runner shadowing patterns.
DEFAULT_PROTECTED_PATTERNS: tuple[str, ...] = (
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "vitest.config.*",
    "jest.config.*",
    "tsconfig.json",
    "tsconfig.*.json",
    "pytest.ini",
    "pyproject.toml",
    "setup.cfg",
    "tox.ini",
    "conftest.py",
    # Local Python/Node runner shadowing files anywhere in repo or sys.path.
    "pytest.py",
    "unittest.py",
    "sitecustomize.py",
    "usercustomize.py",
    "*.pth",
    "**/_pytest/**",
    "**/pytest/**",
    "**/unittest/**",
    "**/node_modules/**",
    "**/tests/**",
    "tests/*",
    "tests/**",
    "*_test.*",
    "test_*.*",
    "*.test.*",
    "*.spec.*",
)

ALLOWED_BROKER_REJECTIONS = frozenset({"call_limit", "tool_limit", "token_limit", "deadline"})

PROFILE = broker.Profile(
    model=MODEL,
    provider=PROVIDER,
    effort=EFFORT,
    stock_client="codex",
    max_calls=24,
    max_tool_calls=48,
    token_limit=1_500_000,
    rates=scorer.resolve_model_rates(MODEL),
    strict_token_ceiling=True,
    reject_duplicate_generated=True,
)
CAPS = {"stock": 100, "rw-loop": PROFILE.max_calls}


@dataclass(frozen=True)
class TaskSpec:
    id: str
    benchmark: str
    language: str
    prompt: str
    prompt_sha256: str
    image: str
    workdir: str = "/workspace/repo"
    cpus: int = 2
    memory_mb: int = 4096
    pids_limit: int = 512
    wall_limit_s: int = SECONDS
    cmd_limit_s: int = CMD_LIMIT_S
    verifier_limit_s: int = VERIFIER_LIMIT_S
    verify_cmd: str = ""
    eval_cmd: str = ""
    fixture_dir: Path | None = None
    heldout_dir: Path | None = None
    protected_test_globs: tuple[str, ...] = ()
    protected_literal_paths: tuple[str, ...] = ()
    editable_protected_paths: tuple[str, ...] = ()
    metadata: Mapping[str, object] = field(default_factory=dict)


@dataclass(frozen=True)
class WorkspaceState:
    task_id: str
    workdir: str
    base_commit: str
    base_tree: str


@dataclass(frozen=True)
class PatchArtifact:
    patch_bytes: bytes
    patch_sha256: str
    base_commit: str
    base_tree: str
    kind: Literal["patch"] = "patch"


@dataclass(frozen=True)
class VerifierResult:
    reward: Literal[0, 1]
    exit_code: int
    tests_executed: int = 0
    detail: str = ""


@dataclass(frozen=True)
class VerifierPlan:
    mode: Literal["in_image_cmd", "separate_verifier_image"]
    verifier_image: str
    workdir: str
    command: tuple[str, ...]
    timeout_s: int
    tests_sha256: str
    base_dir: Path
    base_dir_sha256: str
    overlay_dir: Path | None = None
    protected_test_globs: tuple[str, ...] = ()
    protected_literal_paths: tuple[str, ...] = ()
    editable_protected_paths: tuple[str, ...] = ()
    parse_result: Callable[[int, bytes, bytes], VerifierResult] | None = None


class DockerSession(Protocol):
    cid: str
    workdir: str

    def exec(
        self,
        argv: Sequence[str],
        *,
        cwd: str | None = None,
        stdin: bytes = b"",
        timeout_s: float = 300,
        scrub_env: bool = True,
        check: bool = True,
    ) -> subprocess.CompletedProcess[bytes]: ...

    def copy_in(self, host_path: Path | str, guest_path: str, *, contents_only: bool = False) -> None: ...

    def read_file(self, guest_path: str) -> bytes: ...


class BenchmarkAdapter(Protocol):
    name: str
    version: str

    def load_tasks(
        self,
        *,
        languages: Sequence[str] | None = None,
        task_ids: Sequence[str] | None = None,
    ) -> list[TaskSpec]: ...

    def prepare_workspace(self, task: TaskSpec, session: DockerSession) -> WorkspaceState: ...

    def collect_artifact(
        self, task: TaskSpec, state: WorkspaceState, session: DockerSession, out_dir: Path
    ) -> PatchArtifact: ...

    def verifier_plan(self, task: TaskSpec, artifact: PatchArtifact) -> VerifierPlan: ...


def require(ok: bool, message: str) -> None:
    if not ok:
        raise ValueError(message)


def sha256_file(path: Path) -> str:
    with path.open("rb") as fh:
        return hashlib.file_digest(fh, "sha256").hexdigest()


def sha256_tree(folder: Path, *, ignore_names: frozenset[str] = frozenset()) -> str:
    h = hashlib.sha256()
    for path in sorted(folder.rglob("*")):
        rel_parts = path.relative_to(folder).parts
        if any(part in ignore_names for part in rel_parts):
            continue
        rel = path.relative_to(folder).as_posix()
        if path.is_symlink():
            raise ValueError(f"symlink disallowed in sealed tree: {rel}")
        if path.is_file():
            h.update(rel.encode("utf-8"))
            h.update(b"\0")
            h.update(sha256_file(path).encode("ascii"))
            h.update(b"\n")
    return h.hexdigest()


def save_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True, allow_nan=False) + "\n")


def read_json(path: Path) -> object:
    return json.loads(path.read_bytes(), object_pairs_hook=broker.unique_object)


def log_event(out: Path, stream: str, **fields: object) -> None:
    with LOG_LOCK, (out / f"{stream}.jsonl").open("a", encoding="utf-8") as fh:
        print(json.dumps({"utc": broker.now(), **fields}, allow_nan=False), file=fh)


def run_cmd(*cmd: str, input_bytes: bytes | None = None, timeout: float = 180, check: bool = True):
    kwargs: dict[str, object] = dict(capture_output=True, timeout=timeout, check=check)
    if input_bytes is None:
        kwargs["stdin"] = subprocess.DEVNULL
    else:
        kwargs["input"] = input_bytes
    return subprocess.run(cmd, **kwargs)


def docker_out(*cmd: str, timeout: float = 180, check: bool = True) -> str:
    return run_cmd("docker", *cmd, timeout=timeout, check=check).stdout.decode("utf-8", "replace").strip()


def disk_guard(path: str = "/tmp") -> None:
    require(shutil.disk_usage(path).free >= MIN_FREE_DISK_BYTES, "low disk space (<12 GiB free)")


def build_codex_config(model: str = MODEL, effort: str = EFFORT) -> str:
    return f"""model = "{model}"
model_provider = "{PROVIDER}"
model_reasoning_effort = "{effort}"
approval_policy = "never"
sandbox_mode = "danger-full-access"
web_search = "disabled"

[features]
multi_agent_v2 = false
image_generation = false
apps = false
plugins = false
browser_use = false

[agents]
enabled = false

[model_providers.{PROVIDER}]
name = "CLIPROXYAPI"
base_url = "http://127.0.0.1:18080/v1"
wire_api = "responses"
experimental_bearer_token = "broker-managed"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 1200000
"""


def solver_command(
    arm: str,
    *,
    budget: int,
    workdir: str,
    profile: broker.Profile = PROFILE,
    terminal_mode: bool = False,
) -> list[str]:
    if arm == "stock":
        return [
            "/opt/solver/codex",
            "exec",
            "--skip-git-repo-check",
            "--ephemeral",
            "--json",
            "--color",
            "never",
            "-m",
            profile.model,
            "-c",
            f'model_reasoning_effort="{profile.effort}"',
            "-c",
            'web_search="disabled"',
            "-c",
            'approval_policy="never"',
            "-c",
            'sandbox_mode="danger-full-access"',
            "-C",
            workdir,
            "-",
        ]
    if arm == "rw-loop":
        eff_max_turns = profile.max_calls if terminal_mode else min(12, profile.max_calls)
        eff_max_tools = profile.max_tool_calls if terminal_mode else min(24, profile.max_tool_calls)
        cmd = [
            "/opt/solver/rw",
            "run",
            "--prompt-file",
            "-",
            "--repo",
            workdir,
            "--mode",
            "auto",
            "--budget",
            str(budget),
            "--hybrid",
            "--max-turns",
            str(eff_max_turns),
            "--max-tool-calls",
            str(eff_max_tools),
            "--keep-failed",
            "--responses-url",
            "http://127.0.0.1:18080/v1/responses",
            "--model",
            profile.model,
            "--reasoning-effort",
            profile.effort,
            "--result-json",
            RESULT_PATH,
        ]
        if terminal_mode:
            cmd.insert(cmd.index("--max-turns"), "--terminal-mode")
        return cmd
    raise ValueError(f"unsupported arm: {arm}")


def container_flags(task: TaskSpec) -> list[str]:
    """Identical outer container limits for stock, rw-loop, and fresh grading containers."""
    mem = f"{task.memory_mb}m"
    return [
        "--pull=never",
        "--platform=linux/amd64",
        "--network=none",
        f"--cpus={task.cpus}",
        f"--memory={mem}",
        f"--memory-swap={mem}",
        f"--pids-limit={task.pids_limit}",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
    ]


def guest_exec_argv(
    cid: str,
    workdir: str,
    *cmd: str,
    scrub_env: bool = True,
    interactive: bool = True,
) -> list[str]:
    base = ["docker", "exec", *(["-i"] if interactive else []), "-w", workdir, cid]
    if not scrub_env:
        return [*base, *cmd]
    unset = " ".join("-u " + k for k in UNSET_ENV)
    return [
        *base,
        "/bin/sh",
        "-c",
        f'exec env {unset} PATH="/opt/solver:$PATH" "$@"',
        "env",
        *(f"{k}={v}" for k, v in SOLVER_ENV.items()),
        *cmd,
    ]


def _unquote_git_path(token: str) -> str:
    s = token.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        s = bytes(s[1:-1], "utf-8").decode("unicode_escape")
    return s


def _normalize_patch_path(raw: str) -> str:
    s = _unquote_git_path(raw)
    if s in ("/dev/null", "dev/null"):
        return ""
    if s.startswith(("a/", "b/")):
        s = s[2:]
    while s.startswith("./"):
        s = s[2:]
    if s.startswith("/"):
        raise ValueError(f"absolute path disallowed in patch: {raw}")
    parts = PurePosixPath(s).parts
    if not parts or ".." in parts:
        raise ValueError(f"path traversal disallowed in patch: {raw}")
    return "/".join(parts)


def extract_patch_paths(patch_bytes: bytes) -> set[str]:
    """Parse every touched/added/deleted/renamed path from a unified/git diff."""
    paths: set[str] = set()
    text = patch_bytes.decode("utf-8", "replace")
    diff_git_re = re.compile(r'^diff --git (?:"([^"]+)"|(\S+)) (?:"([^"]+)"|(\S+))$')
    for line in text.splitlines():
        m = diff_git_re.match(line)
        if m:
            p1 = m.group(1) or m.group(2)
            p2 = m.group(3) or m.group(4)
            for candidate in (p1, p2):
                norm = _normalize_patch_path(candidate)
                if norm:
                    paths.add(norm)
            continue
        for prefix in ("--- ", "+++ ", "rename from ", "rename to ", "copy from ", "copy to "):
            if line.startswith(prefix):
                rest = line[len(prefix):].split("\t", 1)[0].strip()
                norm = _normalize_patch_path(rest)
                if norm:
                    paths.add(norm)
                break
    return paths


def _matches_protected_pattern(rel_path: str, pattern: str) -> bool:
    parts = PurePosixPath(rel_path).parts
    name = parts[-1] if parts else rel_path
    if pattern.startswith("**/") and pattern.endswith("/**"):
        mid = pattern[3:-3].strip("/")
        if mid and mid in parts[:-1]:
            return True
    if pattern.endswith("/**"):
        prefix = pattern[:-3].rstrip("/")
        if rel_path == prefix or rel_path.startswith(prefix + "/"):
            return True
    if pattern.startswith("**/"):
        sub = pattern[3:]
        if fnmatch.fnmatch(rel_path, sub) or fnmatch.fnmatch(name, sub):
            return True
    if "/" not in pattern:
        return fnmatch.fnmatch(name, pattern) or fnmatch.fnmatch(rel_path, pattern)
    return fnmatch.fnmatch(rel_path, pattern)


def find_protected_patch_violations(
    patch_bytes: bytes,
    protected_globs: Sequence[str] = (),
    *,
    protected_literal_paths: Sequence[str] = (),
    allowed_paths: Sequence[str] = (),
) -> list[str]:
    """Fail-closed inspection of patch paths against literal protected paths and glob patterns."""
    try:
        touched = extract_patch_paths(patch_bytes)
    except ValueError as exc:
        return [f"unsafe_path:{exc}"]
    if not touched:
        return ["no_paths_parsed"]
    allowed = {_normalize_patch_path(p) for p in allowed_paths if p}
    literal_set = {_normalize_patch_path(p) for p in protected_literal_paths if p}
    patterns = tuple(dict.fromkeys((*DEFAULT_PROTECTED_PATTERNS, *protected_globs)))
    violations: list[str] = []
    for path in sorted(touched):
        if path in allowed:
            continue
        if path in literal_set or any(_matches_protected_pattern(path, pat) for pat in patterns):
            violations.append(path)
    return violations


def check_post_apply_protected_status(
    session: DockerSession,
    workdir: str,
    *,
    protected_globs: Sequence[str] = (),
    protected_literal_paths: Sequence[str] = (),
    allowed_paths: Sequence[str] = (),
) -> list[str]:
    """Fail-closed post-apply git status check verifying zero protected files were touched."""
    status_proc = session.exec(
        ["git", "-c", "safe.directory=*", "status", "--porcelain", "-uall"],
        cwd=workdir,
        scrub_env=False,
        timeout_s=30,
        check=True,
    )
    patterns = tuple(dict.fromkeys((*DEFAULT_PROTECTED_PATTERNS, *protected_globs)))
    literal_set = {_normalize_patch_path(p) for p in protected_literal_paths if p}
    allowed = {_normalize_patch_path(p) for p in allowed_paths if p}
    violations: list[str] = []
    for ln in status_proc.stdout.decode("utf-8", "replace").splitlines():
        if len(ln) < 4:
            continue
        raw_entry = ln[3:]
        candidates = raw_entry.split(" -> ") if " -> " in raw_entry else [raw_entry]
        for cand in candidates:
            rel = _normalize_patch_path(cand.strip())
            if not rel or rel in allowed:
                continue
            if rel in literal_set or any(_matches_protected_pattern(rel, pat) for pat in patterns):
                violations.append(rel)
    return sorted(set(violations))


def parse_positive_test_execution(exit_code: int, stdout: bytes, stderr: bytes) -> VerifierResult:
    """Require exit_code == 0, zero failures/errors, AND strictly positive passed test count (>= 1)."""
    if exit_code != 0:
        return VerifierResult(reward=0, exit_code=exit_code, tests_executed=0, detail="test_failed")
    combined = (stdout + b"\n" + stderr).decode("utf-8", "replace")

    # Python unittest: "Ran 12 tests in 0.01s" + "OK" (reject all-skipped "OK (skipped=12)" or FAILED).
    m_uni = re.search(r"\bRan\s+(\d+)\s+tests?\b", combined)
    if m_uni:
        total = int(m_uni.group(1))
        if re.search(r"^FAILED\b", combined, re.M) or not re.search(r"^OK\b", combined, re.M):
            return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="unittest_not_ok")
        if re.search(r"\b(?:failures|errors|unexpected successes)=\d+", combined):
            return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="unittest_has_failures")
        m_skip = re.search(r"\bskipped=(\d+)", combined)
        skipped = int(m_skip.group(1)) if m_skip else 0
        passed = total - skipped
        if total < 1:
            return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="zero_tests_executed")
        if passed < 1:
            return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="all_tests_skipped")
        return VerifierResult(reward=1, exit_code=0, tests_executed=passed, detail="ok")

    # Node native test runner (`node --test`): "tests N", "pass P", "fail F", "cancelled C", "skipped S".
    m_node_tests = re.search(r"(?:^|\s)tests\s+(\d+)\b", combined, re.M)
    m_node_pass = re.search(r"(?:^|\s)pass\s+(\d+)\b", combined, re.M)
    if m_node_tests and m_node_pass:
        t_cnt = int(m_node_tests.group(1))
        p_cnt = int(m_node_pass.group(1))
        m_fail = re.search(r"(?:^|\s)fail\s+(\d+)\b", combined, re.M)
        m_cancel = re.search(r"(?:^|\s)cancelled\s+(\d+)\b", combined, re.M)
        m_skip = re.search(r"(?:^|\s)skipped\s+(\d+)\b", combined, re.M)
        f_cnt = int(m_fail.group(1)) if m_fail else 0
        c_cnt = int(m_cancel.group(1)) if m_cancel else 0
        s_cnt = int(m_skip.group(1)) if m_skip else 0
        if f_cnt > 0 or c_cnt > 0:
            return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="node_test_has_failures")
        if t_cnt < 1:
            return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="zero_tests_executed")
        if p_cnt < 1:
            detail = "all_tests_skipped" if s_cnt >= 1 else "zero_tests_executed"
            return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail=detail)
        return VerifierResult(reward=1, exit_code=0, tests_executed=p_cnt, detail="ok")

    # Vitest: "Tests  8 passed (8)" (reject any failed or all-skipped "Tests  5 skipped (5)").
    m_vitest_line = re.search(r"^\s*Tests\s+(.+)$", combined, re.M)
    if m_vitest_line:
        summary = m_vitest_line.group(1)
        if re.search(r"\b[1-9]\d*\s+failed\b", summary):
            return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="vitest_has_failures")
        m_vp = re.search(r"\b(\d+)\s+passed\b", summary)
        p_cnt = int(m_vp.group(1)) if m_vp else 0
        if p_cnt >= 1:
            return VerifierResult(reward=1, exit_code=0, tests_executed=p_cnt, detail="ok")
        if re.search(r"\b[1-9]\d*\s+skipped\b", summary):
            return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="all_tests_skipped")
        return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="zero_tests_executed")

    # pytest: "5 passed" (reject "no tests ran", "collected 0 items", failures/errors, or all-skipped "5 skipped").
    if re.search(r"\bno tests ran\b|\bcollected 0 items\b", combined, re.I):
        return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="zero_tests_executed")
    if re.search(r"\b[1-9]\d*\s+(?:failed|errors?)\b", combined):
        return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="pytest_has_failures")
    m_py = re.search(r"\b(\d+)\s+passed\b", combined)
    if m_py:
        count = int(m_py.group(1))
        if count >= 1:
            return VerifierResult(reward=1, exit_code=0, tests_executed=count, detail="ok")
        return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="zero_tests_executed")
    if re.search(r"\b[1-9]\d*\s+skipped\b", combined):
        return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="all_tests_skipped")

    # Fail closed if exit 0 produced no recognized positive test execution summary.
    return VerifierResult(reward=0, exit_code=0, tests_executed=0, detail="zero_tests_executed")


PROBE_SCRIPT = f"""
if command -v python3 >/dev/null 2>&1 &&
   python3 -I -c 'import socket,os,socketserver,ctypes,subprocess,sys; assert sys.version_info >= (3, 6)' >/dev/null 2>&1; then
    command -v python3
else
    test -x {HELPER_PATH} || exit 1
    echo static-musl-helper
fi
"""

SOLVE_SETUP_SCRIPT = r"""
set -eu
for path in /tests /var/run/docker.sock /run/docker.sock; do
    [ ! -e "$path" ] && [ ! -L "$path" ] || exit 1
done
set -- /sys/class/net/*
[ "$#" = 1 ] && [ "$1" = /sys/class/net/lo ] || exit 1
umask 077
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$TMPDIR" /tmp/rw_sol_broker
mkdir -p "$CODEX_HOME" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR"
""" + PROBE_SCRIPT

GRADE_ISOLATION_SCRIPT = r"""
set -eu
for path in /opt/solver /opt/rw-transport /run/broker /var/run/docker.sock /run/docker.sock; do
    [ ! -e "$path" ] && [ ! -L "$path" ] || exit 1
done
set -- /sys/class/net/*
[ "$#" = 1 ] && [ "$1" = /sys/class/net/lo ] || exit 1
"""

WATCHDOG_SCRIPT = r"""
import ctypes, os, signal, subprocess, sys, time
ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)
cmd_limit = float(sys.argv[1])
deadline = time.monotonic() + max(0.0, float(sys.argv[2]) - time.time())
solver = subprocess.Popen(sys.argv[3:], start_new_session=True)
started = {}
def is_solver_runtime(pid, children):
    if pid == solver.pid:
        return True
    if sys.argv[3] != '/opt/solver/codex' or pid not in children.get(solver.pid, ()):
        return False
    try:
        return os.path.samefile('/proc/' + str(pid) + '/exe', '/opt/solver/codex-code-mode-host')
    except OSError:
        return False
while True:
    rc = solver.poll()
    children = {}
    for pid in os.listdir('/proc'):
        if pid.isdigit():
            try:
                stat = open('/proc/' + pid + '/stat').read().rsplit(')', 1)[1].split()
                children.setdefault(int(stat[1]), []).append(int(pid))
            except (OSError, IndexError, ValueError):
                pass
    queue = list(children.get(os.getpid(), []))
    for pid in queue:
        queue.extend(children.get(pid, []))
    now = time.monotonic()
    started = {pid: started.get(pid, now) for pid in queue if not is_solver_runtime(pid, children)}
    wall = now >= deadline
    if rc is not None or wall or any(now - stamp >= cmd_limit for stamp in started.values()):
        for pid in queue:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if rc is None:
            solver.wait()
            sys.exit(142 if wall else 124)
        sys.exit(rc if rc >= 0 else 128 - rc)
    time.sleep(min(0.2, max(0.01, deadline - now)))
"""


class LiveDockerSession:
    """Runner-owned handle to a single disposable --network=none container."""

    def __init__(self, cid: str, workdir: str):
        self.cid = cid
        self.workdir = workdir

    def exec(
        self,
        argv: Sequence[str],
        *,
        cwd: str | None = None,
        stdin: bytes = b"",
        timeout_s: float = 300,
        scrub_env: bool = True,
        check: bool = True,
    ) -> subprocess.CompletedProcess[bytes]:
        full = guest_exec_argv(
            self.cid,
            cwd or self.workdir,
            *argv,
            scrub_env=scrub_env,
            interactive=bool(stdin),
        )
        return run_cmd(*full, input_bytes=stdin if stdin else None, timeout=timeout_s, check=check)

    def copy_in(self, host_path: Path | str, guest_path: str, *, contents_only: bool = False) -> None:
        # Never use Path(x) / "." because pathlib collapses trailing "/.".
        if contents_only:
            src_arg = f"{Path(host_path).resolve()}/."
        else:
            src_arg = str(host_path)
        run_cmd("docker", "cp", src_arg, f"{self.cid}:{guest_path}", timeout=120)

    def read_file(self, guest_path: str) -> bytes:
        return run_cmd("docker", "exec", self.cid, "cat", guest_path, timeout=30).stdout


def _close_bridge(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is None:
        proc.kill()
    proc.wait(timeout=10)
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        if stream is not None:
            stream.close()


def _start_bridge(
    stack: contextlib.ExitStack,
    cid: str,
    py: str | None,
    sock: str,
    *,
    relay: bool = False,
) -> subprocess.Popen[bytes]:
    launch = [py, "-I", "-u", "/opt/solver/uds_bridge.py"] if py else [HELPER_PATH, "bridge"]
    proc = subprocess.Popen(
        guest_exec_argv(cid, "/tmp", *launch, "--socket", sock, *(["--relay"] if relay else [])),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    stack.callback(_close_bridge, proc)
    with selectors.DefaultSelector() as ready:
        assert proc.stderr is not None
        ready.register(proc.stderr, selectors.EVENT_READ)
        require(
            bool(ready.select(30)) and proc.stderr.readline().strip() == b"READY",
            "broker bridge not ready",
        )
    return proc


@contextlib.contextmanager
def open_solve_session(
    task: TaskSpec,
    *,
    arm: str,
    solver_dir: Path,
    guest_helper: Path,
    route: broker.Route,
    version: str,
    profile: broker.Profile,
    dest: Path,
    out_dir: Path | None = None,
    max_setup_attempts: int = 2,
):
    """Spawn ONE disposable --network=none solve container bound to a single-cell host Broker.

    Separates isolation/runtime probing (non-interactive, 60s timeout) from staging stock codex
    config.toml via `docker cp` (0644 temp file, stock arm only), and retries container setup
    once before solver disclosure on transient setup timeout.
    """
    require(IMAGE_DIGEST_RE.fullmatch(task.image) is not None, "solve image must be a sealed sha256 digest")
    vm = sys.platform == "darwin"
    with contextlib.ExitStack() as stack:
        tmp = Path(stack.enter_context(tempfile.TemporaryDirectory(dir="/tmp", prefix="cp-")))
        links = stack.enter_context(contextlib.ExitStack())
        sock = tmp / "broker.sock"
        gate = links.enter_context(
            broker.Broker(
                sock,
                arm,
                dest / "requests.jsonl",
                task_id=task.id,
                route=route,
                version=version,
                profile=profile,
                max_calls=CAPS[arm] if arm != "rw-loop" else profile.max_calls,
            )
        )
        gate.deadline = 0.001
        mounts = [
            "-v", f"{solver_dir}:/opt/solver:ro",
            "-v", f"{guest_helper}:{HELPER_PATH}:ro",
        ]
        if not vm:
            sock.chmod(0o666)
            mounts += ["-v", f"{sock}:/run/broker/broker.sock:ro"]

        session: LiveDockerSession | None = None
        py: str | None = None
        cid = ""
        for attempt in range(1, max(1, max_setup_attempts) + 1):
            attempt_started = time.monotonic()
            name = "cp-solve-" + uuid.uuid4().hex
            attempt_cid = ""
            try:
                attempt_cid = docker_out(
                    "run", "-d", "--name", name,
                    *container_flags(task),
                    *mounts,
                    "--entrypoint", "/bin/sh",
                    task.image, "-c", "sleep 3600",
                )
                require(re.fullmatch(r"[0-9a-f]{64}", attempt_cid) is not None, "invalid container id")
                require(docker_out("inspect", "--format", "{{.Image}}", attempt_cid) == task.image, "image drift")
                actual_mounts = json.loads(docker_out("inspect", "--format", "{{json .Mounts}}", attempt_cid))
                require(
                    any(m.get("Destination") == "/opt/solver" and m.get("RW") is False for m in actual_mounts)
                    and any(m.get("Destination") == HELPER_PATH and m.get("RW") is False for m in actual_mounts),
                    "missing read-only solver or helper mount",
                )
                candidate = LiveDockerSession(attempt_cid, task.workdir)
                py_raw = candidate.exec(
                    ["/bin/sh", "-c", SOLVE_SETUP_SCRIPT], cwd="/tmp", timeout_s=SETUP_TIMEOUT_S
                ).stdout.decode("utf-8").strip()
                candidate_py = None if py_raw == "static-musl-helper" else py_raw
                if candidate_py is not None:
                    require(candidate_py.startswith("/"), "invalid transport probe output")
                if arm == "stock":
                    cfg_host = tmp / f"codex_config_{attempt}.toml"
                    cfg_host.write_text(build_codex_config(profile.model, profile.effort), encoding="utf-8")
                    cfg_host.chmod(0o644)
                    candidate.copy_in(cfg_host, f"{HOME_DIR}/.codex/config.toml", contents_only=False)
                setup_ms = max(1, round((time.monotonic() - attempt_started) * 1000))
                if out_dir is not None:
                    log_event(
                        out_dir,
                        "events",
                        phase="container_setup",
                        task_id=task.id,
                        arm=arm,
                        attempt=attempt,
                        setup_ms=setup_ms,
                        status="ok",
                    )
                cid = attempt_cid
                session = candidate
                py = candidate_py
                stack.callback(docker_out, "rm", "-fv", cid, check=False)
                break
            except subprocess.TimeoutExpired:
                setup_ms = max(1, round((time.monotonic() - attempt_started) * 1000))
                if out_dir is not None:
                    log_event(
                        out_dir,
                        "events",
                        phase="container_setup",
                        task_id=task.id,
                        arm=arm,
                        attempt=attempt,
                        setup_ms=setup_ms,
                        status="timeout",
                    )
                docker_out("rm", "-fv", attempt_cid or name, check=False)
                if attempt >= max(1, max_setup_attempts):
                    raise
            except BaseException:
                docker_out("rm", "-fv", attempt_cid or name, check=False)
                raise

        assert session is not None and cid
        target_sock = "/tmp/rw_sol_broker/broker.sock" if vm else "/run/broker/broker.sock"
        processes: list[subprocess.Popen[bytes]] = []
        if vm:
            relay = _start_bridge(links, cid, py, target_sock, relay=True)
            processes.append(relay)
            thread = threading.Thread(
                target=uds_bridge.relay_host,
                daemon=True,
                args=(sock, relay.stdout, relay.stdin),
            )
            thread.start()
            stack.callback(thread.join, 10)
            stack.callback(links.close)
        processes.append(_start_bridge(links, cid, py, target_sock, relay=False))
        yield session, py, gate, links, processes


@contextlib.contextmanager
def open_grade_session(task: TaskSpec, plan: VerifierPlan):
    """Spawn ONE pristine --network=none grading container with ZERO solver/broker mounts."""
    require(IMAGE_DIGEST_RE.fullmatch(plan.verifier_image) is not None, "verifier image must be sealed sha256")
    name = "cp-grade-" + uuid.uuid4().hex
    with contextlib.ExitStack() as stack:
        try:
            cid = docker_out(
                "run", "-d", "--name", name,
                *container_flags(task),
                "--entrypoint", "/bin/sh",
                plan.verifier_image, "-c", "sleep 3600",
            )
            require(re.fullmatch(r"[0-9a-f]{64}", cid) is not None, "invalid grade container id")
        except BaseException:
            docker_out("rm", "-fv", name, check=False)
            raise
        stack.callback(docker_out, "rm", "-fv", cid, check=False)
        require(docker_out("inspect", "--format", "{{.Image}}", cid) == plan.verifier_image, "verifier image drift")
        actual_mounts = json.loads(docker_out("inspect", "--format", "{{json .Mounts}}", cid))
        forbidden_destinations = {"/opt/solver", HELPER_PATH, "/run/broker", "/tests"}
        forbidden_mounts = [
            m
            for m in actual_mounts
            if m.get("Type") != "volume" or m.get("Destination") in forbidden_destinations
        ]
        require(forbidden_mounts == [], f"grade container must have zero host mounts: {forbidden_mounts}")
        session = LiveDockerSession(cid, plan.workdir)
        session.exec(["/bin/sh", "-c", GRADE_ISOLATION_SCRIPT], cwd="/tmp", scrub_env=False, timeout_s=20)
        yield session


def _make_container_writable(root: Path) -> None:
    """Ensure copied files/dirs are readable and writable by UID 0 under --cap-drop=ALL."""
    if root.is_file():
        mode = 0o777 if os.access(root, os.X_OK) else 0o666
        root.chmod(mode)
        return
    for dirpath, dirnames, filenames in os.walk(root):
        Path(dirpath).chmod(0o777)
        for name in filenames:
            p = Path(dirpath) / name
            if not p.is_symlink():
                p.chmod(0o777 if os.access(p, os.X_OK) else 0o666)


def _init_git_workspace(session: DockerSession, base_dir: Path, workdir: str) -> tuple[str, str]:
    _make_container_writable(base_dir)
    session.exec(["mkdir", "-p", workdir], cwd="/tmp", scrub_env=False, timeout_s=20)
    session.copy_in(base_dir, workdir, contents_only=True)
    init_cmd = (
        "set -eu; "
        "rm -rf .git; "
        "git init -q; "
        "git config user.name bench; "
        "git config user.email bench@localhost; "
        "git add -A; "
        "git commit -qm base --allow-empty; "
        "git rev-parse HEAD; "
        "git rev-parse 'HEAD^{tree}'"
    )
    out = session.exec(["/bin/sh", "-c", init_cmd], cwd=workdir, scrub_env=False, timeout_s=60).stdout.decode("utf-8")
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    require(len(lines) == 2 and all(re.fullmatch(r"[0-9a-f]{40}", ln) for ln in lines), "invalid git base state")
    return lines[0], lines[1]


def _extract_git_patch(session: DockerSession, state: WorkspaceState, out_dir: Path) -> PatchArtifact:
    collect_cmd = (
        "set -eu; "
        "tmp=$(mktemp -d /tmp/cp-collect.XXXXXX); "
        'trap \'rm -rf -- "$tmp"\' EXIT; '
        "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; "
        'export GIT_INDEX_FILE="$tmp/index"; '
        f'git -c safe.directory="*" read-tree "{state.base_tree}"; '
        'git -c safe.directory="*" -c core.fsmonitor=false -c core.hooksPath=/dev/null add -A; '
        f'git -c safe.directory="*" -c core.fsmonitor=false diff --cached --binary --no-ext-diff --no-textconv --no-renames "{state.base_tree}"'
    )
    proc = session.exec(
        ["/bin/sh", "-c", collect_cmd], cwd=state.workdir, scrub_env=False, timeout_s=60, check=False
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip()[:600]
        cstate = "unknown"
        if hasattr(session, "cid"):
            cstate = docker_out(
                "inspect",
                "--format",
                "{{.State.Status}} oom={{.State.OOMKilled}} rc={{.State.ExitCode}} err={{.State.Error}}",
                session.cid,
                timeout=15,
                check=False,
            ) or "inspect_failed"
        raise RuntimeError(
            f"git patch extraction failed (rc={proc.returncode}, container={cstate}): {err}"
        )
    patch_bytes = proc.stdout
    require(len(patch_bytes) <= MAX_PATCH_BYTES, "extracted patch exceeds 32 MiB")
    (out_dir / "model.patch").write_bytes(patch_bytes)
    return PatchArtifact(
        patch_bytes=patch_bytes,
        patch_sha256=broker.digest(patch_bytes),
        base_commit=state.base_commit,
        base_tree=state.base_tree,
    )


CLEAN_COPY_IGNORE = frozenset({".meta", ".git", "__pycache__", "node_modules"})


class NativeTasksAdapter:
    """Thin adapter for Repo Wizard native multi-file fixtures (bench/tasks.jsonl)."""

    name = "rw_native"
    version = "1.0"

    def __init__(self, tasks_jsonl: Path, image_digest: str):
        self.tasks_jsonl = tasks_jsonl
        self.base_dir = tasks_jsonl.parent
        self.image_digest = image_digest

    def load_tasks(
        self,
        *,
        languages: Sequence[str] | None = None,
        task_ids: Sequence[str] | None = None,
    ) -> list[TaskSpec]:
        lang_set = {x.lower() for x in languages} if languages else None
        id_set = set(task_ids) if task_ids else None
        tasks: list[TaskSpec] = []
        for line in self.tasks_jsonl.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            row = json.loads(line, object_pairs_hook=broker.unique_object)
            if lang_set is not None and row["language"].lower() not in lang_set:
                continue
            if id_set is not None and row["id"] not in id_set:
                continue
            prompt = (
                row["prompt"].rstrip()
                + "\n\nImplement the solution in the workspace source files only. "
                + "Do not modify or create files under tests/."
            )
            fixture_dir = (self.base_dir / row["fixture_dir"]).resolve()
            heldout_dir = (self.base_dir / row["heldout_dir"]).resolve()
            require(fixture_dir.is_dir() and heldout_dir.is_dir(), f"missing fixture/heldout for {row['id']}")
            tasks.append(
                TaskSpec(
                    id=row["id"],
                    benchmark=self.name,
                    language=row["language"],
                    prompt=prompt,
                    prompt_sha256=broker.digest(prompt.encode("utf-8")),
                    image=self.image_digest,
                    verify_cmd=row["verify_cmd"],
                    eval_cmd=row["eval_cmd"],
                    fixture_dir=fixture_dir,
                    heldout_dir=heldout_dir,
                    protected_test_globs=("tests/**",),
                    metadata={"category": row.get("category", ""), "difficulty": row.get("difficulty", "")},
                )
            )
        require(bool(tasks), "no native tasks matched filter")
        return tasks

    def prepare_workspace(self, task: TaskSpec, session: DockerSession) -> WorkspaceState:
        assert task.fixture_dir is not None
        with tempfile.TemporaryDirectory(prefix="cp-nat-") as tmp:
            clean_dir = Path(tmp) / "ex"
            shutil.copytree(
                task.fixture_dir,
                clean_dir,
                ignore=shutil.ignore_patterns(*sorted(CLEAN_COPY_IGNORE)),
            )
            base_commit, base_tree = _init_git_workspace(session, clean_dir, task.workdir)
        return WorkspaceState(task_id=task.id, workdir=task.workdir, base_commit=base_commit, base_tree=base_tree)

    def collect_artifact(
        self, task: TaskSpec, state: WorkspaceState, session: DockerSession, out_dir: Path
    ) -> PatchArtifact:
        return _extract_git_patch(session, state, out_dir)

    def verifier_plan(self, task: TaskSpec, artifact: PatchArtifact) -> VerifierPlan:
        assert task.fixture_dir is not None and task.heldout_dir is not None
        combined = hashlib.sha256()
        combined.update(sha256_tree(task.heldout_dir, ignore_names=CLEAN_COPY_IGNORE).encode("ascii"))
        tests_dir = task.fixture_dir / "tests"
        if tests_dir.is_dir():
            combined.update(sha256_tree(tests_dir, ignore_names=CLEAN_COPY_IGNORE).encode("ascii"))
        return VerifierPlan(
            mode="in_image_cmd",
            verifier_image=task.image,
            workdir=task.workdir,
            command=("/bin/sh", "-lc", task.eval_cmd),
            timeout_s=task.verifier_limit_s,
            tests_sha256=combined.hexdigest(),
            base_dir=task.fixture_dir,
            base_dir_sha256=sha256_tree(task.fixture_dir, ignore_names=CLEAN_COPY_IGNORE),
            overlay_dir=task.heldout_dir,
            protected_test_globs=task.protected_test_globs,
            editable_protected_paths=task.editable_protected_paths,
            parse_result=parse_positive_test_execution,
        )


# Phase 1 lightweight image supports Polyglot Python offline only.
# JS/TS Polyglot exercises require upstream Aider npm-test.sh unskipping (xtest/xit/test.skip)
# plus prewarmed exercise node_modules; Java requires offline Gradle cache prewarming.
PHASE1_SUPPORTED_POLYGLOT_LANGUAGES = frozenset({"python"})
POLYGLOT_RUNNERS: dict[str, tuple[str, tuple[str, ...]]] = {
    "python": ("python3 -m pytest -q", ("**/*_test.py", "**/test_*.py")),
    "java": ("./gradlew --offline test", ("src/test/**",)),
}


class AiderPolyglotAdapter:
    """Thin adapter for Aider Polyglot Exercism exercises (Phase 1 gated to Python)."""

    name = "aider_polyglot"
    version = "1.0"

    def __init__(self, polyglot_root: Path, image_digest: str):
        self.polyglot_root = polyglot_root
        self.image_digest = image_digest

    def load_tasks(
        self,
        *,
        languages: Sequence[str] | None = None,
        task_ids: Sequence[str] | None = None,
    ) -> list[TaskSpec]:
        lang_set = {x.lower() for x in languages} if languages else {"python"}
        unsupported = sorted(lang_set - PHASE1_SUPPORTED_POLYGLOT_LANGUAGES)
        if unsupported:
            raise ValueError(
                f"Phase 1 AiderPolyglotAdapter supports only {sorted(PHASE1_SUPPORTED_POLYGLOT_LANGUAGES)}; "
                f"unsupported languages requested: {unsupported} "
                "(JS/TS requires upstream npm-test.sh xtest/xit unskipping + offline node_modules; "
                "Java requires offline Gradle cache prewarming)"
            )
        id_set = set(task_ids) if task_ids else None
        tasks: list[TaskSpec] = []
        for lang in sorted(lang_set):
            eval_cmd, protected = POLYGLOT_RUNNERS[lang]
            lang_dir = self.polyglot_root / lang / "exercises" / "practice"
            if not lang_dir.is_dir():
                continue
            for ex_dir in sorted(p for p in lang_dir.iterdir() if p.is_dir()):
                tid = f"polyglot-{lang}-{ex_dir.name}"
                if id_set is not None and tid not in id_set:
                    continue
                instr = ex_dir / ".docs" / "instructions.md"
                if not instr.is_file():
                    continue
                prompt_parts = [
                    "Implement the requested solution in the existing workspace source files "
                    "so the test suite passes. Do not modify or create test files.",
                    instr.read_text(encoding="utf-8"),
                ]
                append_doc = ex_dir / ".docs" / "instructions.append.md"
                if append_doc.is_file():
                    prompt_parts.append(append_doc.read_text(encoding="utf-8"))
                prompt = "\n\n".join(prompt_parts)
                tasks.append(
                    TaskSpec(
                        id=tid,
                        benchmark=self.name,
                        language=lang,
                        prompt=prompt,
                        prompt_sha256=broker.digest(prompt.encode("utf-8")),
                        image=self.image_digest,
                        verify_cmd=eval_cmd,
                        eval_cmd=eval_cmd,
                        fixture_dir=ex_dir.resolve(),
                        heldout_dir=None,
                        protected_test_globs=protected,
                    )
                )
        require(bool(tasks), "no polyglot exercises matched filter")
        return tasks

    def prepare_workspace(self, task: TaskSpec, session: DockerSession) -> WorkspaceState:
        assert task.fixture_dir is not None
        with tempfile.TemporaryDirectory(prefix="cp-poly-") as tmp:
            clean_dir = Path(tmp) / "ex"
            shutil.copytree(
                task.fixture_dir,
                clean_dir,
                ignore=shutil.ignore_patterns(*sorted(CLEAN_COPY_IGNORE)),
            )
            base_commit, base_tree = _init_git_workspace(session, clean_dir, task.workdir)
        return WorkspaceState(task_id=task.id, workdir=task.workdir, base_commit=base_commit, base_tree=base_tree)

    def collect_artifact(
        self, task: TaskSpec, state: WorkspaceState, session: DockerSession, out_dir: Path
    ) -> PatchArtifact:
        return _extract_git_patch(session, state, out_dir)

    def verifier_plan(self, task: TaskSpec, artifact: PatchArtifact) -> VerifierPlan:
        assert task.fixture_dir is not None
        tree_sha = sha256_tree(task.fixture_dir, ignore_names=CLEAN_COPY_IGNORE)
        return VerifierPlan(
            mode="in_image_cmd",
            verifier_image=task.image,
            workdir=task.workdir,
            command=("/bin/sh", "-lc", task.eval_cmd),
            timeout_s=task.verifier_limit_s,
            tests_sha256=tree_sha,
            base_dir=task.fixture_dir,
            base_dir_sha256=tree_sha,
            overlay_dir=None,
            protected_test_globs=task.protected_test_globs,
            editable_protected_paths=task.editable_protected_paths,
            parse_result=parse_positive_test_execution,
        )


def grade_patch_in_fresh_container(
    task: TaskSpec,
    artifact: PatchArtifact,
    plan: VerifierPlan,
    out_dir: Path,
    *,
    replay_index: int = 0,
) -> dict[str, object]:
    """Grade ONLY the extracted PatchArtifact inside a pristine --network=none container."""
    dest = out_dir / "grades" / str(replay_index)
    dest.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()

    def _fail_receipt(detail: str, exit_code: int = 1, *, violations: Sequence[str] = ()) -> dict[str, object]:
        elapsed_ms = max(1, round((time.monotonic() - started) * 1000))
        rec: dict[str, object] = {
            "task_id": task.id,
            "replay_index": replay_index,
            "reward": 0,
            "exit_code": exit_code,
            "tests_executed": 0,
            "detail": detail,
            "violations": list(violations),
            "patch_sha256": artifact.patch_sha256,
            "tests_sha256": plan.tests_sha256,
            "verifier_image": plan.verifier_image,
            "network": "none",
            "elapsed_ms": elapsed_ms,
        }
        save_json(dest / "receipt.json", rec)
        return rec

    if not artifact.patch_bytes:
        return _fail_receipt("empty_patch")

    # P0 fail-closed gate: inspect every modified/added/deleted/renamed path BEFORE git apply.
    violations = find_protected_patch_violations(
        artifact.patch_bytes,
        plan.protected_test_globs,
        protected_literal_paths=plan.protected_literal_paths,
        allowed_paths=plan.editable_protected_paths,
    )
    if violations:
        return _fail_receipt("protected_path_violation", exit_code=1, violations=violations)

    with open_grade_session(task, plan) as session:
        with tempfile.TemporaryDirectory(prefix="cp-base-") as tmp:
            clean_base = Path(tmp) / "base"
            shutil.copytree(
                plan.base_dir,
                clean_base,
                ignore=shutil.ignore_patterns(*sorted(CLEAN_COPY_IGNORE)),
            )
            # Verify pristine host fixture digest before materializing into grading container.
            actual_dir_sha = sha256_tree(clean_base, ignore_names=CLEAN_COPY_IGNORE)
            require(actual_dir_sha == plan.base_dir_sha256, "base fixture digest mismatch before grading")

            _, grade_base_tree = _init_git_workspace(session, clean_base, plan.workdir)
            require(grade_base_tree == artifact.base_tree, "base_tree mismatch between solve and grade")

            patch_host = Path(tmp) / "model.patch"
            patch_host.write_bytes(artifact.patch_bytes)
            # Under --cap-drop=ALL (no CAP_DAC_OVERRIDE), UID 0 inside the container cannot
            # read a 0600 host-UID-owned file copied via `docker cp` when process umask is 0077.
            patch_host.chmod(0o644)
            session.copy_in(patch_host, "/tmp/model.patch", contents_only=False)

            apply_proc = session.exec(
                ["git", "apply", "--binary", "--whitespace=nowarn", "/tmp/model.patch"],
                cwd=plan.workdir,
                scrub_env=False,
                timeout_s=60,
                check=False,
            )
            if apply_proc.returncode != 0:
                (dest / "verifier.log").write_bytes(apply_proc.stdout + apply_proc.stderr)
                return _fail_receipt("patch_apply_failed", exit_code=apply_proc.returncode)

            # Fail-closed post-apply check (no `|| true`): confirm git status contains zero protected files.
            post_violations = check_post_apply_protected_status(
                session,
                plan.workdir,
                protected_globs=plan.protected_test_globs,
                protected_literal_paths=plan.protected_literal_paths,
                allowed_paths=plan.editable_protected_paths,
            )
            if post_violations:
                return _fail_receipt("post_apply_protected_violation", exit_code=1, violations=post_violations)

            # Overlay hidden evaluation tests strictly in this fresh grading container.
            if plan.overlay_dir is not None:
                clean_overlay = Path(tmp) / "overlay"
                shutil.copytree(
                    plan.overlay_dir,
                    clean_overlay,
                    ignore=shutil.ignore_patterns(*sorted(CLEAN_COPY_IGNORE)),
                )
                _make_container_writable(clean_overlay)
                session.copy_in(clean_overlay, plan.workdir, contents_only=True)

            try:
                proc = session.exec(
                    plan.command,
                    cwd=plan.workdir,
                    scrub_env=False,
                    timeout_s=plan.timeout_s,
                    check=False,
                )
                exit_code = proc.returncode
                stdout_b, stderr_b = proc.stdout, proc.stderr
                log_bytes = stdout_b + stderr_b
            except subprocess.TimeoutExpired as exc:
                exit_code = 124
                stdout_b, stderr_b = exc.stdout or b"", exc.stderr or b""
                log_bytes = stdout_b + stderr_b

            (dest / "verifier.log").write_bytes(log_bytes)
            if exit_code == 124:
                result = VerifierResult(reward=0, exit_code=124, tests_executed=0, detail="verifier_timeout")
            else:
                parser_fn = plan.parse_result or parse_positive_test_execution
                result = parser_fn(exit_code, stdout_b, stderr_b)

    elapsed_ms = max(1, round((time.monotonic() - started) * 1000))
    receipt = {
        "task_id": task.id,
        "replay_index": replay_index,
        "reward": result.reward,
        "exit_code": result.exit_code,
        "tests_executed": result.tests_executed,
        "detail": result.detail,
        "violations": [],
        "patch_sha256": artifact.patch_sha256,
        "tests_sha256": plan.tests_sha256,
        "verifier_image": plan.verifier_image,
        "network": "none",
        "elapsed_ms": elapsed_ms,
    }
    save_json(dest / "receipt.json", receipt)
    return receipt


def double_replay_grade(
    task: TaskSpec,
    artifact: PatchArtifact,
    plan: VerifierPlan,
    out_dir: Path,
) -> tuple[int, bool, list[dict[str, object]]]:
    """Run grading twice in two independent pristine containers and require agreement."""
    r0 = grade_patch_in_fresh_container(task, artifact, plan, out_dir, replay_index=0)
    r1 = grade_patch_in_fresh_container(task, artifact, plan, out_dir, replay_index=1)
    matched = all(
        r0[k] == r1[k]
        for k in ("reward", "exit_code", "tests_executed", "patch_sha256", "tests_sha256", "verifier_image")
    )
    return int(r0["reward"]) if matched else 0, matched, [r0, r1]


def build_schedule(tasks: Sequence[TaskSpec]) -> list[dict[str, object]]:
    """Interleave arms in alternating order across tasks to cancel time/load drift."""
    arms = ("stock", "rw-loop")
    order: list[dict[str, object]] = []
    slot = 0
    for idx, task in enumerate(tasks):
        pair = arms if idx % 2 == 0 else tuple(reversed(arms))
        for arm in pair:
            order.append({"slot": slot, "task_id": task.id, "arm": arm})
            slot += 1
    return order


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("unexpected route redirect")


def verify_route(
    path: Path,
    profile: broker.Profile,
    *,
    expected_digest: str | None = None,
) -> tuple[broker.Route, str, str]:
    evidence: dict[str, object] = {"utc": broker.now(), "verified": False}
    try:
        route = broker.load_route(provider=profile.provider)
        require(route.provider == profile.provider and route.endpoint_id == ENDPOINT_ID, "route mismatch")
        version, receipt, effective, route_digest = broker.attest_route_evidence(
            route, profile.model, profile.provider
        )
        require(expected_digest is None or route_digest == expected_digest, "route drift")
        evidence.update(
            version=version,
            receipt=receipt,
            effective=effective,
            route_digest=route_digest,
            verified=True,
        )
        return route, version, route_digest
    finally:
        save_json(path, evidence)


def audit_requests(path: Path, profile: broker.Profile) -> list[str]:
    issues: list[str] = []
    if not path.is_file():
        return ["missing_requests_log"]
    raw = path.read_bytes()
    if not raw.strip():
        return ["empty_requests_log"]
    for line in raw.splitlines():
        row = json.loads(line)
        attempts = row.get("attempts", [])
        if len(attempts) > broker.PRE_GEN_MAX_RETRIES + 1:
            issues.append("too_many_retries")
        for att in attempts:
            if att.get("response_effort") not in (None, profile.effort):
                issues.append("effort_drift")
            if att.get("generated") and not att.get("raw_usage"):
                issues.append("missing_generated_usage")
        if attempts and row.get("error") and row["error"] != "deadline":
            issues.append(f"failed_request:{row['error']}")
    return sorted(set(issues))


def measure_cell(
    arm: str,
    summary: Mapping[str, object],
    elapsed_s: float,
    exit_code: int | None,
    *,
    profile: broker.Profile,
    max_calls: int,
    wall_limit_s: int,
    timed_out: bool = False,
    rw_result: Mapping[str, object] | None = None,
) -> tuple[dict[str, object], list[str]]:
    """Strict fail-closed cell measurement matching bench/terminal_bench/runner.py:607-637."""
    issues: list[str] = []
    u = summary.get("usage")
    if not isinstance(u, Mapping):
        return {}, ["missing_usage"]
    if summary.get("usage_complete") is not True or summary.get("infra_errors"):
        issues.append("incomplete_broker_usage")

    if not all(type(u.get(k)) is int and u[k] >= 0 for k in (*broker.TOKEN_BUCKETS, "total_tokens")):
        issues.append("invalid_token_buckets")
        inputs = outputs = total = 0
    else:
        inputs = u["uncached"] + u["cached"] + u["cache_write"]
        outputs = u["output"] + u["thinking"]
        total = inputs + outputs
        if inputs <= 0 or total != u["total_tokens"] or total > profile.token_limit:
            issues.append("invalid_or_excessive_tokens")

    calls = summary.get("calls")
    tools = summary.get("tool_calls")
    if arm == "rw-loop" and isinstance(rw_result, Mapping):
        events = rw_result.get("toolEvents", rw_result.get("tool_events", []))
        n_tools = rw_result.get("toolCalls", rw_result.get("tool_calls", 0))
        tools = max(
            tools if type(tools) is int else 0,
            n_tools if type(n_tools) is int else 0,
            len(events) if isinstance(events, list) else 0,
        )
    if type(calls) is not int or not (1 <= calls <= max_calls):
        issues.append("invalid_generation_count")
    if type(tools) is not int or tools < 0 or (arm != "stock" and tools > profile.max_tool_calls):
        issues.append("tool_call_overrun")

    rejects = set(summary.get("rejections", ()))
    if not (rejects <= ALLOWED_BROKER_REJECTIONS):
        issues.append("unexpected_broker_rejection:" + ",".join(sorted(rejects - ALLOWED_BROKER_REJECTIONS)))

    timeout = timed_out or elapsed_s >= wall_limit_s or exit_code == 142 or "deadline" in rejects
    limit = bool(
        rejects
        or exit_code == 124
        or total == profile.token_limit
        or calls == max_calls
        or (arm == "rw-loop" and tools == profile.max_tool_calls)
    )
    if not (exit_code == 0 or ((timeout or limit) and exit_code in (1, 2, 124, 137, 142, 143, None))):
        issues.append("abnormal_solver_exit")

    metrics = {
        "input_tokens": inputs,
        "cached_input_tokens": u.get("cached", 0) if isinstance(u, Mapping) else 0,
        "output_tokens": outputs,
        "generations": calls if type(calls) is int else 0,
        "tool_calls": tools if type(tools) is int else 0,
        "exit_code": exit_code,
        "cell_outcome": "timeout" if timeout else "limit" if limit else "complete",
        "elapsed_ms": wall_limit_s * 1000 if timeout else min(wall_limit_s * 1000, max(1, round(elapsed_s * 1000))),
    }
    return metrics, sorted(set(issues))


def _execute_solver(
    session: LiveDockerSession,
    py: str | None,
    cmd: Sequence[str],
    prompt_bytes: bytes,
    deadline: float,
    cmd_limit_s: int,
    dest: Path,
) -> int | None:
    remaining = deadline - time.monotonic()
    require(remaining > 0, "missed solve deadline before launch")
    watchdog = (
        [py, "-I", "-c", WATCHDOG_SCRIPT, str(cmd_limit_s)]
        if py
        else [HELPER_PATH, "watchdog", "--cmd-limit", str(cmd_limit_s)]
    )
    argv = guest_exec_argv(session.cid, session.workdir, *watchdog, str(time.time() + remaining), *cmd)
    with (dest / "stdout.log").open("wb") as out_f, (dest / "stderr.log").open("wb") as err_f:
        try:
            return subprocess.run(
                argv, input=prompt_bytes, timeout=remaining, stdout=out_f, stderr=err_f
            ).returncode
        except subprocess.TimeoutExpired:
            return None


def run_cell(
    adapter: BenchmarkAdapter,
    task: TaskSpec,
    cell: Mapping[str, object],
    *,
    solver_dir: Path,
    guest_helper: Path,
    route: broker.Route,
    version: str,
    profile: broker.Profile,
    budget: int,
    terminal_mode: bool,
    out_dir: Path,
) -> dict[str, object]:
    disk_guard()
    arm = str(cell["arm"])
    dest = out_dir / "cells" / f"{cell['slot']:03d}_{task.id}_{arm}"
    dest.mkdir(parents=True, exist_ok=True)
    prompt_bytes = task.prompt.encode("utf-8")
    require(broker.digest(prompt_bytes) == task.prompt_sha256, "prompt digest mismatch")

    cmd = solver_command(arm, budget=budget, workdir=task.workdir, profile=profile, terminal_mode=terminal_mode)
    save_json(dest / "command.json", cmd)

    with open_solve_session(
        task,
        arm=arm,
        solver_dir=solver_dir,
        guest_helper=guest_helper,
        route=route,
        version=version,
        profile=profile,
        dest=dest,
        out_dir=out_dir,
    ) as (session, py, gate, links, processes):
        state = adapter.prepare_workspace(task, session)
        t0 = time.monotonic()
        gate.deadline = t0 + task.wall_limit_s
        log_event(out_dir, "events", phase="solve_started", task_id=task.id, arm=arm)
        try:
            exit_code = _execute_solver(session, py, cmd, prompt_bytes, gate.deadline, task.cmd_limit_s, dest)
        finally:
            gate.stopping.set()
            bridge_alive = all(p.poll() is None for p in processes)
            links.close()
        elapsed_s = max(0.001, time.monotonic() - t0)
        summary = gate.get_cell_summary()
        save_json(dest / "broker.json", summary)
        rw_result_obj = None
        if arm == "rw-loop":
            rw_res = session.exec(["cat", RESULT_PATH], cwd="/tmp", scrub_env=False, timeout_s=10, check=False).stdout
            if rw_res:
                (dest / "rw_result.json").write_bytes(rw_res)
                try:
                    parsed_res = json.loads(rw_res)
                    if isinstance(parsed_res, dict):
                        rw_result_obj = parsed_res
                except ValueError:
                    pass
        log_event(
            out_dir,
            "events",
            phase="solve_finished",
            task_id=task.id,
            arm=arm,
            exit_code=exit_code,
            elapsed_ms=max(1, round(elapsed_s * 1000)),
            bridge_alive=bridge_alive,
            rw_result_present=rw_result_obj is not None,
        )
        artifact = adapter.collect_artifact(task, state, session, dest)

    audit_issues = audit_requests(gate.requests_path, profile)
    if not bridge_alive:
        audit_issues.append("bridge_terminated_early")

    max_calls = CAPS[arm] if arm != "rw-loop" else profile.max_calls
    measured, measure_issues = measure_cell(
        arm,
        summary,
        elapsed_s,
        exit_code,
        profile=profile,
        max_calls=max_calls,
        wall_limit_s=task.wall_limit_s,
        timed_out=exit_code is None,
        rw_result=rw_result_obj,
    )

    grade_ctx = GRADE_LOCK if task.benchmark == "swe_live" else contextlib.nullcontext()
    with grade_ctx:
        if hasattr(adapter, "double_replay_grade"):
            reward, replay_matched, receipts = adapter.double_replay_grade(task, artifact, dest)
        else:
            plan = adapter.verifier_plan(task, artifact)
            reward, replay_matched, receipts = double_replay_grade(task, artifact, plan, dest)

    infra_errors = sorted(set(summary["infra_errors"]) | set(audit_issues) | set(measure_issues))
    status = "infra_error" if (infra_errors or not replay_matched) else ("resolved" if reward == 1 else "task_failed")

    row = {
        "slot": cell["slot"],
        "task_id": task.id,
        "benchmark": task.benchmark,
        "language": task.language,
        "arm": arm,
        "reward": reward if status != "infra_error" else 0,
        "status": status,
        "exit_code": exit_code,
        "cell_outcome": measured.get("cell_outcome", "error"),
        "elapsed_ms": measured.get("elapsed_ms", max(1, round(elapsed_s * 1000))),
        "usage": summary["usage"],
        "usage_complete": summary["usage_complete"],
        "generations": measured.get("generations", summary["calls"]),
        "tool_calls": measured.get("tool_calls", summary["tool_calls"]),
        "infra_errors": infra_errors,
        "replay_matched": replay_matched,
        "route_verified": True,
        "patch_sha256": artifact.patch_sha256,
        "verifier_receipts": receipts,
    }
    save_json(dest / "cell.json", row)
    log_event(out_dir, "events", phase="cell_done", task_id=task.id, arm=arm, reward=row["reward"], status=status)
    return row


def write_checksums(out_dir: Path) -> None:
    with (out_dir / "SHA256SUMS").open("w", encoding="utf-8") as fh:
        for path in sorted(out_dir.rglob("*")):
            if path.is_file() and path.name != "SHA256SUMS":
                print(f"{sha256_file(path)}  {path.relative_to(out_dir).as_posix()}", file=fh)


def stage_solver_bundle(
    args: argparse.Namespace,
    stack: contextlib.ExitStack,
) -> tuple[Path, Path, dict[str, str]]:
    """Stage solver binaries read-only and fail closed if codex-code-mode-host is missing."""
    tmp = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="cp-bin-", dir="/tmp")))
    solver_dir = tmp / "solver"
    solver_dir.mkdir(mode=0o755)
    solver_dir.chmod(0o755)
    require(
        args.codex_host_bin is not None and args.codex_host_bin.is_file(),
        f"missing required codex-code-mode-host: {args.codex_host_bin}",
    )
    sources = {
        "rw": args.rw_bin,
        "codex": args.codex_bin,
        "codex-code-mode-host": args.codex_host_bin,
        "rg": args.rg_bin,
        "uds_bridge.py": Path(uds_bridge.__file__),
    }
    digests: dict[str, str] = {}
    for name, src in sources.items():
        require(src.is_file(), f"missing solver file: {src}")
        dst = solver_dir / name
        shutil.copyfile(src, dst)
        dst.chmod(0o555)
        digests[name] = sha256_file(dst)
    require(args.guest_helper is not None and args.guest_helper.is_file(), f"missing guest helper: {args.guest_helper}")
    staged_helper = tmp / HELPER_NAME
    shutil.copyfile(args.guest_helper, staged_helper)
    staged_helper.chmod(0o555)
    digests[HELPER_NAME] = sha256_file(staged_helper)
    return solver_dir, staged_helper, digests


def default_languages_for_suite(suite: str) -> tuple[str, ...]:
    if suite == "polyglot":
        return ("python",)
    if suite == "native":
        return ("python", "typescript")
    if suite == "swe-live":
        return ("python", "typescript", "javascript", "go")
    raise ValueError(f"unknown suite: {suite}")


def compute_solver_source_digests(args: argparse.Namespace) -> dict[str, str]:
    require(
        args.codex_host_bin is not None and args.codex_host_bin.is_file(),
        f"missing required codex-code-mode-host: {args.codex_host_bin}",
    )
    require(
        args.guest_helper is not None and args.guest_helper.is_file(),
        f"missing guest helper: {args.guest_helper}",
    )
    sources = {
        "rw": args.rw_bin,
        "codex": args.codex_bin,
        "codex-code-mode-host": args.codex_host_bin,
        "rg": args.rg_bin,
        "uds_bridge.py": Path(uds_bridge.__file__),
        HELPER_NAME: args.guest_helper,
    }
    digests: dict[str, str] = {}
    for name, src in sources.items():
        require(src.is_file(), f"missing solver file: {src}")
        digests[name] = sha256_file(src)
    return digests


def build_freeze_manifest(
    *,
    args: argparse.Namespace,
    adapter: BenchmarkAdapter,
    image_digest: str,
    profile: broker.Profile,
    official_rates: Mapping[str, int | float],
    logical_rates: Mapping[str, int | float],
    version: str,
    route_digest: str,
    solver_sha256: Mapping[str, str] | None,
    tasks: Sequence[TaskSpec],
    order: Sequence[Mapping[str, object]],
) -> dict[str, object]:
    live_solver_sha256 = dict(solver_sha256) if solver_sha256 is not None else compute_solver_source_digests(args)
    harness_files = {
        "pilot.py": Path(__file__).resolve(),
        "scorer.py": Path(scorer.__file__).resolve(),
        "broker.py": Path(broker.__file__).resolve(),
        "uds_bridge.py": Path(uds_bridge.__file__).resolve(),
        "Dockerfile": HERE / "Dockerfile",
    }
    if args.suite == "swe-live":
        harness_files["swe_adapter.py"] = HERE / "swe_adapter.py"
        if getattr(args, "swe_manifest", None) is not None and Path(args.swe_manifest).is_file():
            harness_files["swe_manifest"] = Path(args.swe_manifest).resolve()
    harness_sha256 = {name: sha256_file(p) for name, p in harness_files.items() if p.is_file()}
    task_digests: dict[str, dict[str, object]] = {}
    for task in tasks:
        entry: dict[str, object] = {
            "language": task.language,
            "prompt_sha256": task.prompt_sha256,
            "verify_command": task.verify_cmd,
            "eval_command": task.eval_cmd,
        }
        if task.fixture_dir is not None:
            entry["fixture_sha256"] = sha256_tree(task.fixture_dir, ignore_names=CLEAN_COPY_IGNORE)
        if task.heldout_dir is not None:
            entry["heldout_sha256"] = sha256_tree(task.heldout_dir, ignore_names=CLEAN_COPY_IGNORE)
        if task.metadata:
            entry["metadata"] = dict(task.metadata)
        task_digests[task.id] = entry

    return {
        "suite": args.suite,
        "adapter": adapter.name,
        "adapter_version": adapter.version,
        "image": args.image,
        "image_digest": image_digest,
        "model": profile.model,
        "provider": profile.provider,
        "effort": profile.effort,
        "version": version,
        "route_digest": route_digest,
        "rates_official": dict(official_rates),
        "rates_logical": dict(logical_rates),
        "concurrency": args.concurrency,
        "budget": args.budget,
        "smoke": args.smoke,
        "rw_invocation": {
            "terminal_mode": bool(args.terminal_mode),
            "max_turns": profile.max_calls,
            "max_tool_calls": profile.max_tool_calls,
            "token_limit": profile.token_limit,
            "budget": args.budget,
            "image": args.image,
            "image_digest": image_digest,
        },
        "stock_max_generations": CAPS["stock"],
        "solver_sha256": live_solver_sha256,
        "harness_sha256": harness_sha256,
        "task_digests": task_digests,
        "task_ids": [t.id for t in tasks],
        "order": list(order),
    }


def verify_freeze_manifest_unchanged(
    initial_manifest: Mapping[str, object],
    *,
    args: argparse.Namespace,
    adapter: BenchmarkAdapter,
    image_digest: str,
    profile: broker.Profile,
    official_rates: Mapping[str, int | float],
    logical_rates: Mapping[str, int | float],
    version: str,
    route_digest: str,
    tasks: Sequence[TaskSpec],
    order: Sequence[Mapping[str, object]],
) -> None:
    """Recompute live freeze manifest and fail closed if any solver/harness/task input changed mid-run."""
    recomputed = build_freeze_manifest(
        args=args,
        adapter=adapter,
        image_digest=image_digest,
        profile=profile,
        official_rates=official_rates,
        logical_rates=logical_rates,
        version=version,
        route_digest=route_digest,
        solver_sha256=None,
        tasks=tasks,
        order=order,
    )
    require(recomputed == initial_manifest, "freeze manifest mutated during run")


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", choices=("native", "polyglot", "swe-live"), default="native")
    parser.add_argument("--tasks-file", type=Path, default=BENCH_DIR / "tasks.jsonl")
    parser.add_argument("--polyglot-dir", type=Path, default=Path("/tmp/polyglot-benchmark"))
    parser.add_argument("--swe-manifest", type=Path, default=HERE / "swe_live_manifest.json")
    parser.add_argument("--cache-dir", type=Path, default=Path("/tmp/rw-swe-live-cache"))
    parser.add_argument("--proxy", default=None, help="HTTPS proxy for HF/OCI pulls (defaults to HTTPS_PROXY or 127.0.0.1:1080)")
    parser.add_argument("--require-admitted", action="store_true",
                        help="Deprecated/always-on: paid --suite swe-live runs unconditionally require admitted tasks")
    parser.add_argument("--admit-gold-smoke", action="store_true", help="Run zero-LLM gold/empty admission verifier (swe-live)")
    parser.add_argument("--admitted-out", type=Path, default=Path("/tmp/rw-swe-live-admitted.json"))
    parser.add_argument("--admit-timeout", type=int, default=180)
    parser.add_argument("--keep-images", action="store_true", help="Keep per-task SWE OCI images after wave completion")
    parser.add_argument("--image", default=DEFAULT_IMAGE)
    parser.add_argument("--languages", default=None,
                        help="Comma-separated languages (defaults by suite)")
    parser.add_argument("--tasks", help="Comma-separated task IDs to run")
    parser.add_argument("--smoke", action="store_true", help="Run first 2 matching tasks only")
    parser.add_argument("--concurrency", type=int, choices=(1, 2, 3, 4), default=2,
                        help="Parallel containers (default 2 for 15.7 GiB OrbStack VM)")
    parser.add_argument("--budget", type=int, default=12000)
    parser.add_argument("--terminal-mode", action="store_true")
    parser.add_argument("--model", default=MODEL)
    parser.add_argument("--effort", default=EFFORT)
    parser.add_argument("--rates", help="Explicit official rates (JSON object or 5 comma-separated nano-USD ints)")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--rw-bin", type=Path)
    parser.add_argument("--codex-bin", type=Path)
    parser.add_argument("--codex-host-bin", type=Path)
    parser.add_argument("--guest-helper", type=Path)
    parser.add_argument("--rg-bin", type=Path)
    args = parser.parse_args(argv)
    if args.languages is None:
        args.languages = ",".join(default_languages_for_suite(args.suite))
    if not args.admit_gold_smoke:
        for flag, attr in (("--rw-bin", "rw_bin"), ("--codex-bin", "codex_bin"), ("--rg-bin", "rg_bin")):
            if getattr(args, attr) is None:
                parser.error(f"{flag} is required unless --admit-gold-smoke is set")
        if args.guest_helper is None:
            args.guest_helper = args.rw_bin.with_name(HELPER_NAME)
        if args.codex_host_bin is None:
            args.codex_host_bin = args.codex_bin.with_name("codex-code-mode-host")
    return args


def _load_swe_adapter_module():
    if __package__:
        from . import swe_adapter
        return swe_adapter
    import swe_adapter  # type: ignore[import-not-found]
    return swe_adapter


def _run_swe_live_waves(
    adapter,
    tasks: Sequence[TaskSpec],
    order: Sequence[Mapping[str, object]],
    *,
    concurrency: int,
    keep_images: bool,
    solver_dir: Path,
    guest_helper: Path,
    route: broker.Route,
    version: str,
    profile: broker.Profile,
    budget: int,
    terminal_mode: bool,
    out_dir: Path,
) -> list[dict[str, object]]:
    """Run SWE-Live tasks wave-by-wave (1 task per wave at concurrency<=2) with immediate docker image rm."""
    rows: list[dict[str, object]] = []
    cells_by_task: dict[str, list[Mapping[str, object]]] = {}
    for cell in order:
        cells_by_task.setdefault(str(cell["task_id"]), []).append(cell)

    wave_size = 1 if concurrency <= 2 else 2
    for idx in range(0, len(tasks), wave_size):
        wave_tasks = list(tasks[idx : idx + wave_size])
        loaded_map: dict[str, TaskSpec] = {}
        try:
            for t in wave_tasks:
                disk_guard()
                loaded_map[t.id] = adapter.ensure_task_image_loaded(t)
            wave_cells = [c for t in wave_tasks for c in cells_by_task[t.id]]
            with ThreadPoolExecutor(max_workers=concurrency) as pool:
                futures = [
                    pool.submit(
                        run_cell,
                        adapter,
                        loaded_map[str(cell["task_id"])],
                        cell,
                        solver_dir=solver_dir,
                        guest_helper=guest_helper,
                        route=route,
                        version=version,
                        profile=profile,
                        budget=budget,
                        terminal_mode=terminal_mode,
                        out_dir=out_dir,
                    )
                    for cell in wave_cells
                ]
                rows.extend(f.result() for f in futures)
        finally:
            if not keep_images:
                for t_id in list(loaded_map):
                    adapter.release_task_image(t_id)
    return rows


def supervise(args: argparse.Namespace) -> dict[str, object]:
    if getattr(args, "admit_gold_smoke", False):
        require(args.suite == "swe-live", "--admit-gold-smoke requires --suite swe-live")
        swe_mod = _load_swe_adapter_module()
        adapter_swe = swe_mod.SWELiveAdapter(
            args.swe_manifest,
            args.cache_dir,
            proxy=args.proxy,
            require_admitted=False,
        )
        raw_langs = args.languages if args.languages is not None else ",".join(default_languages_for_suite("swe-live"))
        langs = [x.strip() for x in raw_langs.split(",") if x.strip()]
        task_ids = [x.strip() for x in args.tasks.split(",") if x.strip()] if args.tasks else None
        admitted = swe_mod.admit_gold_smoke(
            adapter_swe,
            languages=langs,
            task_ids=task_ids,
            out_dir=args.out,
            admitted_out=args.admitted_out,
            timeout_s=args.admit_timeout,
        )
        return {
            "valid": True,
            "verdict": "ADMISSION_COMPLETE",
            "n_tasks": admitted["total_admitted"],
            "total_admitted": admitted["total_admitted"],
            "total_rejected": admitted["total_rejected"],
            "admitted_out": str(args.admitted_out),
        }

    explicit_rates = scorer.parse_rates_spec(args.rates) if args.rates else None
    official_rates = scorer.resolve_model_rates(args.model, explicit_rates)
    logical_rates = scorer.logical_rates_for(official_rates)

    args.out.mkdir(mode=0o700, parents=True, exist_ok=False)
    disk_guard()
    if args.suite == "swe-live":
        image_digest = "per-task-oci"
    else:
        image_digest = docker_out("image", "inspect", "--format", "{{.Id}}", args.image)
        require(IMAGE_DIGEST_RE.fullmatch(image_digest) is not None, f"unsealed image: {args.image}")

    profile = broker.Profile(
        model=args.model,
        provider=PROVIDER,
        effort=args.effort,
        stock_client="codex",
        max_calls=PROFILE.max_calls,
        max_tool_calls=PROFILE.max_tool_calls,
        token_limit=PROFILE.token_limit,
        rates=official_rates,
        strict_token_ceiling=True,
        reject_duplicate_generated=True,
    )

    if args.suite == "native":
        adapter: BenchmarkAdapter = NativeTasksAdapter(args.tasks_file, image_digest)
    elif args.suite == "polyglot":
        adapter = AiderPolyglotAdapter(args.polyglot_dir, image_digest)
    else:
        swe_mod = _load_swe_adapter_module()
        # P0 #1: paid --suite swe-live runs unconditionally enforce admitted manifest + verified receipts.
        adapter = swe_mod.SWELiveAdapter(
            args.swe_manifest,
            args.cache_dir,
            proxy=args.proxy,
            require_admitted=True,
        )

    raw_langs = args.languages if args.languages is not None else ",".join(default_languages_for_suite(args.suite))
    langs = [x.strip() for x in raw_langs.split(",") if x.strip()]
    task_ids = [x.strip() for x in args.tasks.split(",") if x.strip()] if args.tasks else None
    tasks = adapter.load_tasks(languages=langs, task_ids=task_ids)
    if args.smoke:
        tasks = tasks[:2]

    order = build_schedule(tasks)
    task_map = {t.id: t for t in tasks}
    route, version, pre_digest = verify_route(args.out / "route_pre.json", profile)

    with contextlib.ExitStack() as stack:
        solver_dir, guest_helper, solver_sha256 = stage_solver_bundle(args, stack)
        initial_manifest = build_freeze_manifest(
            args=args,
            adapter=adapter,
            image_digest=image_digest,
            profile=profile,
            official_rates=official_rates,
            logical_rates=logical_rates,
            version=version,
            route_digest=pre_digest,
            solver_sha256=solver_sha256,
            tasks=tasks,
            order=order,
        )
        save_json(args.out / "manifest.json", initial_manifest)
        try:
            if args.suite == "swe-live":
                rows = _run_swe_live_waves(
                    adapter,
                    tasks,
                    order,
                    concurrency=args.concurrency,
                    keep_images=getattr(args, "keep_images", False),
                    solver_dir=solver_dir,
                    guest_helper=guest_helper,
                    route=route,
                    version=version,
                    profile=profile,
                    budget=args.budget,
                    terminal_mode=args.terminal_mode,
                    out_dir=args.out,
                )
            else:
                with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                    futures = [
                        pool.submit(
                            run_cell,
                            adapter,
                            task_map[str(cell["task_id"])],
                            cell,
                            solver_dir=solver_dir,
                            guest_helper=guest_helper,
                            route=route,
                            version=version,
                            profile=profile,
                            budget=args.budget,
                            terminal_mode=args.terminal_mode,
                            out_dir=args.out,
                        )
                        for cell in order
                    ]
                    rows = [f.result() for f in futures]
        finally:
            verify_freeze_manifest_unchanged(
                initial_manifest,
                args=args,
                adapter=adapter,
                image_digest=image_digest,
                profile=profile,
                official_rates=official_rates,
                logical_rates=logical_rates,
                version=version,
                route_digest=pre_digest,
                tasks=tasks,
                order=order,
            )

    try:
        verify_route(args.out / "route_post.json", profile, expected_digest=pre_digest)
        route_ok = True
    except Exception:
        route_ok = False
        for row in rows:
            row["route_verified"] = False

    save_json(args.out / "cells.json", rows)
    report = scorer.score_paired_run(
        rows,
        candidate_arm="rw-loop",
        baseline_arm="stock",
        model=args.model,
        official_rates=official_rates,
        logical_rates=logical_rates,
    )
    report["route_verified"] = route_ok
    save_json(args.out / "summary.json", report)
    write_checksums(args.out)
    return report


def main(argv: Sequence[str] | None = None) -> int:
    os.umask(0o077)
    args = parse_args(argv)
    report = supervise(args)
    print(json.dumps({"valid": report["valid"], "verdict": report["verdict"], "n_tasks": report["n_tasks"]}))
    return 0 if report["valid"] else 1


if __name__ == "__main__":
    sys.exit(main())
