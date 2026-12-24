"""Trusted serial supervisor for SWE-bench Science v0.2.0 (Challenge v4.0).

Nothing from the evaluator kit is mounted in a solver container.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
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
import tomllib
import uuid
from pathlib import Path

# Importing the frozen supervisor must not add bytecode to the inventoried tree.
if __name__ == "__main__":
    sys.dont_write_bytecode = True

HERE = Path(__file__).resolve().parent
SWE_RACE_DIR = HERE.parent / "swe_race"

if __package__:
    if (HERE / "broker.py").is_file() and (HERE / "uds_bridge.py").is_file():
        from . import broker, uds_bridge
    else:
        if str(SWE_RACE_DIR) not in sys.path:
            sys.path.append(str(SWE_RACE_DIR))
        import broker
        import uds_bridge
else:
    if (HERE / "broker.py").is_file() and (HERE / "uds_bridge.py").is_file():
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
    elif (SWE_RACE_DIR / "broker.py").is_file():
        if str(SWE_RACE_DIR) not in sys.path:
            sys.path.append(str(SWE_RACE_DIR))
    import broker
    import uds_bridge

EVAL = Path("/tmp/rw-swe-science-eval")
SOCKETS = Path("/tmp/rw-swe-science-sock")
OUTPUT_LOCK = threading.Lock()
CONTRACT = "4.0"
BENCHMARK = "SWE-bench Science v0.2.0"
CATALOG = (broker.PROVIDER, broker.ENDPOINT_ID, broker.VERSION)
RELEASE_FILES = ("implementation-freeze.json", "activation.json")
ARMS = list(broker.CAPS)
SECONDS = 1200
SOLVER_UID = 64000
SOLVER_GID = 64000
MAX_PATCH_BYTES = 128 * 1024 * 1024
WORKDIR_PLACEHOLDER = "/app/task_<id>"
DUMMY_WORKDIR = "/app/task_dummy"
RW_RESULT_PATH = "/tmp/sol_tmp/rw_result.json"
LIMITS = dict(
    cpus=2,
    memory_mib=8192,
    pids_limit=384,
    command_seconds=600,
    seconds=SECONDS,
    tokens=broker.TOKEN_LIMIT,
    calls=broker.CAPS,
    rw_loop_tool_calls=broker.RW_LOOP_MAX_TOOL_CALLS,
)
SOURCE = ("broker.py", "uds_bridge.py", "runner.py", "test_runner.py")
ENV = dict(
    HOME="/tmp/sol_home",
    XDG_CONFIG_HOME="/tmp/sol_xdg",
    XDG_DATA_HOME="/tmp/sol_data",
    XDG_CACHE_HOME="/tmp/sol_cache",
    TMPDIR="/tmp/sol_tmp",
)
OPENCODE_CONFIG = {
    "autoupdate": False,
    "permission": {
        "webfetch": "deny",
        "websearch": "deny",
        "task": "deny",
        "subagent": "deny",
        "question": "deny",
    },
    "provider": {
        broker.PROVIDER: {
            "npm": "@ai-sdk/openai",
            "name": "Antigravity",
            "options": {
                "baseURL": "http://127.0.0.1:18080/v1",
                "apiKey": "broker-managed",
            },
            "models": {
                broker.MODEL: {"name": "Gemini 4 Neon High"},
            },
        }
    },
}
OPENCODE_CONFIG_TEXT = json.dumps(OPENCODE_CONFIG, indent=2) + "\n"
ARTIFACTS = ("receipt.json", "verifier/reward.json", "verifier/details.json", "verifier.log")


def source_file(name):
    for folder in (HERE, SWE_RACE_DIR):
        candidate = folder / name
        if candidate.is_file():
            return candidate
    raise RuntimeError(f"missing runner source {name}")


def task_resources(task):
    res = task.get("resources") if isinstance(task.get("resources"), dict) else {}
    cpus = task.get("cpus") or res.get("cpus") or 2
    memory_mb = task.get("memory_mb") or res.get("memory_mb") or 8192
    return int(cpus), int(memory_mb)


def command(arm, budget, workdir=WORKDIR_PLACEHOLDER, positional_dash=False):
    if arm == "stock":
        return [
            "/opt/solver/opencode",
            "run",
            "--standalone",
            "--auto",
            "--format",
            "json",
            "--title",
            "task",
            "-m",
            f"{broker.PROVIDER}/{broker.MODEL}",
        ]
    return [
        "/opt/solver/rw",
        "run",
        *(["-"] if positional_dash else []),
        "--prompt-file",
        "-",
        "--repo",
        workdir,
        "--editable-root",
        "source",
        "--mode",
        "auto",
        "--budget",
        str(budget),
        *(
            ["--max-turns", "1", "--no-verify"]
            if arm == "rw-oneshot"
            else [
                "--hybrid",
                "--max-turns",
                str(broker.CAPS[arm]),
                "--max-tool-calls",
                str(broker.RW_LOOP_MAX_TOOL_CALLS),
                "--keep-failed",
            ]
        ),
        "--responses-url",
        "http://127.0.0.1:18080/v1/responses",
        "--model",
        broker.MODEL,
        "--result-json",
        RW_RESULT_PATH,
    ]


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def save(path, obj):
    path.write_text(json.dumps(obj, indent=2, allow_nan=False) + "\n")


def read(path):
    return json.loads(path.read_bytes())


def append(path, obj):
    with OUTPUT_LOCK, path.open("a") as f:
        print(json.dumps(obj, allow_nan=False), file=f)


def lines(path):
    return [json.loads(line) for line in path.read_bytes().splitlines()]


def run(*cmd, input=None, timeout=600, check=True):
    kwargs = dict(capture_output=True, timeout=timeout, check=check)
    if input is None:
        kwargs["stdin"] = subprocess.DEVNULL
    else:
        kwargs["input"] = input
    return subprocess.run(cmd, **kwargs)


def output(*cmd, **kwargs):
    return run(*cmd, **kwargs).stdout.decode().strip()


def schedule(ids):
    return [
        dict(id=task, arm=arm)
        for j, task in enumerate(ids)
        for arm in ARMS[j % 3 :] + ARMS[: j % 3]
    ]


def inventory(folder):
    require(folder.is_dir() and not folder.is_symlink(), "invalid freeze directory")
    files = {}
    for path in sorted(folder.rglob("*")):
        require(not path.is_symlink() and (path.is_dir() or path.is_file()), "unsafe freeze entry")
        if path.is_file():
            files[path.relative_to(folder).as_posix()] = sha(path)
    return files


def verify_implementation(args, bundle=None):
    release = args.release
    if not release:
        require(not args.freeze_dir, "--freeze-dir requires an activated release")
        return
    if bundle:
        for name in RELEASE_FILES:
            require(sha(release / name) == sha(bundle / name), "activation evidence changed")
    activation = read(release / "activation.json")
    freeze_path = release / "implementation-freeze.json"
    require(
        activation.get("contract") == CONTRACT
        and sha(freeze_path) == activation["freeze_sha256"]
        and sha(args.kit / "SHA256SUMS") == activation["kit_sha256"],
        "activation mismatch",
    )
    implementation = read(freeze_path)
    require(implementation["contract"] == CONTRACT, "wrong freeze contract")
    if args.freeze_dir:
        files = inventory(args.freeze_dir)
        require(files == implementation["files"], "implementation changed")
        if bundle and (args.freeze_dir / "prompts").is_dir():
            templates = {
                k.removeprefix("prompts/"): v
                for k, v in files.items()
                if k.startswith("prompts/")
            }
            require(inventory(bundle / "prompts/templates") == templates, "frozen templates changed")


def kit_locks(kit):
    # Only the activated evaluator kit has these files. Never follow paths
    # supplied by a checksum manifest beyond the flat evaluator inventory.
    required = {"ids.txt", "lock.json", "order.json", "commitment.json", "grade.py", "score.py"}
    allowed = required | {"bootstrap.sh", "preload.py", "CONTRACT.md"}
    seen = set()
    for line in (kit / "SHA256SUMS").read_text().splitlines():
        checksum, name = line.split("  ", 1)
        require(
            name in allowed
            and name not in seen
            and not (kit / name).is_symlink()
            and sha(kit / name) == checksum,
            "kit checksum mismatch",
        )
        seen.add(name)
    require(required <= seen, "missing kit checksum")
    commitment = read(kit / "commitment.json")
    require(commitment["version"] == CONTRACT, "wrong challenge version")
    for name in ("ids.txt", "lock.json"):
        require(sha(kit / name) == commitment["sha256"][name], "task commitment mismatch")
    ids = (kit / "ids.txt").read_text().splitlines()
    lock = read(kit / "lock.json")
    require(
        len(set(ids)) == len(ids) == commitment["tasks"] > 0
        and ids == [t["id"] for t in lock["tasks"]],
        "task lock mismatch",
    )
    require(lock["rev"] == commitment["revision"], "lock revision mismatch")
    require(read(kit / "order.json") == schedule(ids), "rotation mismatch")
    return ids, {t["id"]: t for t in lock["tasks"]}


def verify_image(task, kind):
    tag = task[f"{kind}_image"]
    expected_ids = {task[f"{kind}_manifest"], task[f"{kind}_image_id"]}
    actual = output("docker", "image", "inspect", "--format", "{{.Id}} {{.Architecture}}", tag)
    loaded_id, _, arch = actual.partition(" ")
    require(loaded_id in expected_ids and arch == "amd64", f"{kind} image mismatch")


def locks(args):
    require(sys.version_info[:2] == (3, 12) and __debug__, "use python3.12 without -O")
    verify_implementation(args)
    ids, tasks = kit_locks(args.kit)
    require(
        output("git", "-C", args.science, "rev-parse", "HEAD")
        == read(args.kit / "commitment.json")["revision"],
        "science revision mismatch",
    )
    for task in tasks.values():
        verify_image(task, "environment")
        verify_image(task, "verifier")
    return ids, tasks


def load_collector(science, task):
    toml_path = science / "tasks" / f"task_{task['id']}" / "task.toml"
    require(toml_path.is_file() and not toml_path.is_symlink(), "missing task.toml")
    doc = tomllib.loads(toml_path.read_text(encoding="utf-8"))
    collectors = doc.get("verifier", {}).get("collect")
    require(isinstance(collectors, list) and len(collectors) >= 1, "missing verifier.collect")
    collect = collectors[0]
    require(isinstance(collect, dict), "invalid verifier.collect entry")
    cmd_text = collect.get("command")
    require(isinstance(cmd_text, str) and bool(cmd_text), "missing collector command")
    user = collect.get("user", "solver")
    require(user == "solver", "unexpected collector user")
    expected = task.get("collector_sha256")
    require(isinstance(expected, str) and bool(expected), "missing collector_sha256 in lock")
    cmd_bytes = cmd_text.encode("utf-8")
    require(hashlib.sha256(cmd_bytes).hexdigest() == expected, "collector_sha256 mismatch")
    timeout_sec = float(collect.get("timeout_sec", 180))
    require(timeout_sec > 0, "invalid collector timeout")
    return cmd_bytes, timeout_sec


@contextlib.contextmanager
def stage(args):
    with tempfile.TemporaryDirectory(prefix="rw-solvers-", dir="/tmp") as tmp:
        os.chmod(tmp, 0o755)
        solver = Path(tmp) / "solver"
        solver.mkdir(mode=0o755)
        solver.chmod(0o755)
        bridge_src = Path(uds_bridge.__file__).resolve()
        for source, name in (
            (args.opencode_bin, "opencode"),
            (args.rg_bin, "rg"),
            (args.rw_bin, "rw"),
            (bridge_src, "uds_bridge.py"),
        ):
            require(source.is_file(), f"missing solver file {source}")
            shutil.copyfile(source, solver / name)
            (solver / name).chmod(0o555)
        yield solver


# The child inherits the original stdin pipe. Bound the lifetime of local
# command trees independently of the agent's longer wall-clock allowance.
WATCHDOG = r"""
import os, signal, subprocess, sys, time
solver = subprocess.Popen(sys.argv[1:], start_new_session=True)
started = {}
while True:
    try:
        status = solver.wait(timeout=0.25)
        break
    except subprocess.TimeoutExpired:
        pass
    children = {}
    for pid in os.listdir('/proc'):
        if pid.isdigit():
            try:
                stat = open('/proc/' + pid + '/stat').read().rsplit(')', 1)[1].split()
                children.setdefault(int(stat[1]), []).append(int(pid))
            except (OSError, IndexError, ValueError):
                pass
    queue = list(children.get(solver.pid, []))
    for pid in queue:
        queue.extend(children.get(pid, []))
    now = time.monotonic()
    started = {pid: started.get(pid, now) for pid in queue}
    if any(now - stamp >= 600 for stamp in started.values()):
        for pid in reversed(queue + [solver.pid]):
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        sys.exit(124)
sys.exit(status if status >= 0 else 128 - status)
"""

ISOLATION = r"""
import os, shutil, subprocess, sys
workdir, broker_sock = sys.argv[1], sys.argv[2]
assert os.getuid() == 64000 and os.getgid() == 64000
assert os.getcwd() == workdir and os.path.realpath(workdir) == workdir
assert os.path.realpath(os.environ['HOME']) == '/tmp/sol_home'
assert not os.path.lexists('/var/run/docker.sock')
assert set(os.listdir('/opt/solver')) == {'opencode', 'rg', 'rw', 'uds_bridge.py'}
assert os.path.isdir('/logs/artifacts') and not os.path.islink('/logs/artifacts')
assert os.listdir('/logs/artifacts') == []
assert os.listdir(os.path.dirname(broker_sock)) == [os.path.basename(broker_sock)]
assert os.listdir('/tmp/sol_home') == []
assert os.listdir('/tmp/sol_xdg') == ['opencode']
assert os.listdir('/tmp/sol_xdg/opencode') == ['opencode.json']
assert not os.listdir('/tmp/sol_data') and not os.listdir('/tmp/sol_cache')
print('uid=' + str(os.getuid()) + ' gid=' + str(os.getgid()), flush=True)
print('workdir=' + workdir, flush=True)
print('ip addr', flush=True)
if shutil.which('ip'):
    subprocess.run(['ip', 'addr'], check=True)
else:
    print(open('/proc/net/dev').read())
print('/proc/net/route')
route = open('/proc/net/route').read()
print(route)
assert not route.strip().splitlines()[1:]
assert set(os.listdir('/sys/class/net')) == {'lo'}
print('docker.sock absent')
print('env')
for key in sorted(os.environ):
    if key in ('PATH', 'HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TMPDIR',
               'PYTHONPATH', 'OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS',
               'NUMEXPR_MAX_THREADS', 'PYTHONDONTWRITEBYTECODE', 'HF_HUB_OFFLINE', 'PIP_NO_INDEX',
               'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_DISABLE_MODELS_FETCH'):
        print(key + '=' + os.environ[key])
"""

PROBE = r"""
import http.client
c = http.client.HTTPConnection('127.0.0.1', 18080, timeout=10)
c.request('GET', '/v1/models')
r = c.getresponse()
assert r.status == 403
r.read()
"""

DUMMY_COLLECTOR = """#!/bin/sh
set -eu
umask 077
cd /app/task_dummy
artifacts=/logs/artifacts
test -d "$artifacts" && test ! -L "$artifacts"
output="$artifacts/model.patch"
rm -f -- "$output"
test -z "$(find "$artifacts" -mindepth 1 -maxdepth 1 -print -quit)"
tmp=$(mktemp -d "$artifacts/.collect.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
test "$(id -u)" -eq 64000
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
base=$(git rev-parse 'HEAD^{tree}')
export GIT_INDEX_FILE="$tmp/index"
git read-tree "$base"
git -c core.fsmonitor=false -c core.hooksPath=/dev/null add -A -- source/
git -c core.fsmonitor=false diff --cached --binary --no-ext-diff --no-textconv --no-renames "$base" -- source/ >"$tmp/patch"
test "$(wc -c < "$tmp/patch")" -le 134217728
mv -- "$tmp/patch" "$output"
"""


UNSET_ENV = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
)


class Container:
    def __init__(self, name, arm, *, dummy=False):
        self.name = name
        self.arm = arm
        self.dummy = dummy

    def execute(self, *cmd, workdir="/tmp", **kwargs):
        env = dict(ENV)
        if self.arm == "stock":
            env["OPENCODE_DISABLE_AUTOUPDATE"] = "1"
            env["OPENCODE_DISABLE_MODELS_FETCH"] = "1"
            path_expr = 'PATH="/opt/solver:${PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"'
        else:
            path_expr = 'PATH="$PATH"'
        if self.dummy:
            # Dummy preflight masks a real task image: strip image env so no task metadata leaks.
            sh_cmd = f'exec env -i {path_expr} "$@"'
        else:
            # Preserve official SWE-bench Science image env (PYTHONPATH, OMP_NUM_THREADS, etc.)
            # while isolating HOME/XDG/TMPDIR and stripping any proxy or API-key variables.
            # Keep all -u options strictly before NAME=VALUE assignments for POSIX/GNU env.
            unset_expr = " ".join(f"-u {key}" for key in UNSET_ENV)
            sh_cmd = f'exec env {unset_expr} {path_expr} "$@"'
        return run(
            "docker",
            "exec",
            "-i",
            "-w",
            workdir,
            self.name,
            "sh",
            "-c",
            sh_cmd,
            "env",
            *(f"{k}={v}" for k, v in env.items()),
            *cmd,
            **kwargs,
        )

    def prepare(self, task, *, dummy=False, broker_sock="/run/broker/broker.sock"):
        self.execute("mkdir", "-m", "700", *ENV.values())
        self.execute("mkdir", "-m", "700", "/tmp/sol_xdg/opencode")
        self.execute(
            "sh",
            "-c",
            'cat > "$XDG_CONFIG_HOME/opencode/opencode.json"',
            input=OPENCODE_CONFIG_TEXT.encode(),
        )
        workdir = DUMMY_WORKDIR if dummy else task["workdir"]
        if dummy:
            self.execute("mkdir", "-p", f"{workdir}/source")
            self.execute("git", "init", "-q", workdir)
            self.execute(
                "git",
                "-C",
                workdir,
                "-c",
                "user.name=dummy",
                "-c",
                "user.email=dummy@localhost",
                "commit",
                "-qm",
                "base",
                "--allow-empty",
            )
        else:
            default_meta = run(
                "docker", "exec", "-i", self.name, "sh", "-c", "pwd && id -u"
            ).stdout.decode().splitlines()
            require(
                default_meta == [workdir, str(SOLVER_UID)],
                f"container default workdir/uid mismatch: {default_meta}",
            )
        isolation = self.execute(
            "python3", "-I", "-c", ISOLATION, workdir, broker_sock, workdir=workdir
        ).stdout
        uid = self.execute("id", "-u", workdir=workdir).stdout.decode().strip()
        require(uid == str(SOLVER_UID), "solver uid mismatch")
        base = self.execute("git", "-C", workdir, "rev-parse", "HEAD").stdout.decode().strip()
        require(re.fullmatch("[0-9a-f]{40}", base), "invalid base")
        tree = self.execute("git", "-C", workdir, "rev-parse", "HEAD^{tree}").stdout.decode().strip()
        require(re.fullmatch("[0-9a-f]{40}", tree), "invalid tree")
        count = self.execute("git", "-C", workdir, "rev-list", "--all", "--count").stdout.strip()
        require(count == b"1", "checkout history is not truncated")
        require(not self.execute("git", "-C", workdir, "status", "--porcelain").stdout, "dirty base")
        if not dummy:
            require(base == task["baseline_revision"], "baseline revision mismatch")
            require(tree == task["tree"], "baseline tree mismatch")
            instr_sha = (
                self.execute(
                    "python3",
                    "-I",
                    "-c",
                    "import hashlib, pathlib, sys; "
                    "print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())",
                    f"{workdir}/instruction.md",
                    workdir=workdir,
                )
                .stdout.decode()
                .strip()
            )
            require(instr_sha == task["instruction_sha256"], "container instruction mismatch")
        return isolation + f"BASE={base}\nTREE={tree}\n".encode(), base

    def collect_patch(self, workdir, collector_script, timeout):
        deadline = time.monotonic() + timeout
        # Ensure /logs/artifacts is clean before invoking official [[verifier.collect]].
        self.execute(
            "sh",
            "-ec",
            'test -d /logs/artifacts && test ! -L /logs/artifacts '
            '&& find /logs/artifacts -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +',
            workdir="/tmp",
            timeout=min(30, max(0.1, deadline - time.monotonic())),
        )
        run(
            "docker",
            "exec",
            "-i",
            "-w",
            workdir,
            self.name,
            "sh",
            "-s",
            input=collector_script,
            timeout=max(0.1, deadline - time.monotonic()),
        )
        patch_bytes = run(
            "docker",
            "exec",
            self.name,
            "cat",
            "/logs/artifacts/model.patch",
            timeout=min(60, max(0.1, deadline - time.monotonic())),
        ).stdout
        require(len(patch_bytes) <= MAX_PATCH_BYTES, "patch exceeds 128 MiB")
        return patch_bytes


def start_bridge(name, *, socket_path="/run/broker/broker.sock", relay=False):
    proc = subprocess.Popen(
        [
            "docker",
            "exec",
            "-i",
            "-w",
            "/tmp",
            name,
            "python3",
            "-I",
            "-u",
            "/opt/solver/uds_bridge.py",
            "--socket",
            socket_path,
            *(["--relay"] if relay else []),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        with selectors.DefaultSelector() as ready:
            ready.register(proc.stderr, selectors.EVENT_READ)
            require(
                ready.select(30) and proc.stderr.readline().strip() == b"READY",
                "relay did not become ready" if relay else "bridge did not become ready",
            )
    except BaseException:
        proc.kill()
        proc.communicate()
        raise
    return proc


@contextlib.contextmanager
def isolated(task, cell, solver, log, route, version, *, dummy=False):
    name = "rw-cell-" + uuid.uuid4().hex
    container = Container(name, cell["arm"], dummy=dummy)
    SOCKETS.mkdir(mode=0o700, exist_ok=True)
    require(
        not SOCKETS.is_symlink()
        and SOCKETS.stat().st_uid == os.getuid()
        and not SOCKETS.stat().st_mode & 0o077,
        "unsafe socket root",
    )
    sock = SOCKETS / f"b-{uuid.uuid4().hex}.sock"
    vm = sys.platform == "darwin"
    broker_sock = "/tmp/sol_broker/broker.sock" if vm else "/run/broker/broker.sock"
    cpus, memory_mb = task_resources(task)
    with tempfile.TemporaryDirectory(prefix="cell-", dir=SOCKETS) as tmp:
        with broker.Broker(
            sock,
            cell["arm"],
            log,
            task_id=cell["id"],
            route=route,
            version=version,
            max_calls=0 if dummy else broker.CAPS[cell["arm"]],
        ) as gate:
            if not vm:
                Path(tmp).chmod(0o755)
                sock.chmod(0o666)
                (Path(tmp) / "broker.sock").hardlink_to(sock)
            processes = []
            relay_thread = None
            try:
                docker_cmd = [
                    "docker",
                    "run",
                    "-d",
                    "--name",
                    name,
                    "--platform=linux/amd64",
                    "--pull=never",
                    "--network=none",
                    f"--cpus={cpus}",
                    f"--memory={memory_mb}m",
                    "--pids-limit=384",
                    "--cap-drop=ALL",
                    "--security-opt=no-new-privileges",
                    "-v",
                    f"{solver}:/opt/solver:ro",
                    "--tmpfs",
                    f"/logs/artifacts:rw,uid={SOLVER_UID},gid={SOLVER_GID},mode=0700",
                ]
                if not vm:
                    docker_cmd.extend(["-v", f"{tmp}:/run/broker"])
                if dummy:
                    # Mask the task checkout cleanly so zero holdout data is visible.
                    docker_cmd.extend(
                        ["--tmpfs", f"/app:rw,uid={SOLVER_UID},gid={SOLVER_GID},mode=0755"]
                    )
                    task_wd = task.get("workdir", "")
                    if task_wd and not Path(task_wd).is_relative_to(Path("/app")):
                        docker_cmd.extend(
                            [
                                "--tmpfs",
                                f"{task_wd}:rw,uid={SOLVER_UID},gid={SOLVER_GID},mode=0755",
                            ]
                        )
                    docker_cmd.extend(["-w", "/tmp"])
                docker_cmd.extend(["--entrypoint=sleep", task["environment_image"], "3600"])
                run(*docker_cmd)
                actual = output("docker", "inspect", "--format", "{{.Image}}", name)
                require(
                    actual in (task["environment_manifest"], task["environment_image_id"]),
                    "running image changed",
                )
                if vm:
                    container.execute("mkdir", "-m", "700", "/tmp/sol_broker")
                    relay = start_bridge(name, socket_path=broker_sock, relay=True)
                    processes.append(relay)
                    relay_thread = threading.Thread(
                        target=uds_bridge.relay_host,
                        daemon=True,
                        args=(sock, relay.stdout, relay.stdin),
                    )
                    relay_thread.start()
                isolation, base = container.prepare(task, dummy=dummy, broker_sock=broker_sock)
                processes.append(start_bridge(name, socket_path=broker_sock))
                yield container, gate, isolation, base
            finally:
                try:
                    # A failed docker run may leave no container to remove. Keep
                    # the original setup failure instead of masking its stderr.
                    run("docker", "rm", "-f", name, timeout=60, check=sys.exc_info()[0] is None)
                finally:
                    for proc in processes:
                        if proc.poll() is None:
                            proc.kill()
                        proc.wait(timeout=10)
                    if relay_thread:
                        relay_thread.join(timeout=10)
                    for proc in processes:
                        for stream in (proc.stdin, proc.stdout, proc.stderr):
                            stream.close()


def preflight(task, solver, route, version, budget):
    with tempfile.TemporaryDirectory() as tmp:
        log = Path(tmp) / "requests.jsonl"
        with isolated(
            task, dict(arm="stock", id="dummy"), solver, log, route, version, dummy=True
        ) as (container, gate, _, _):
            container.execute("python3", "-I", "-c", PROBE, timeout=20)
            require(gate.get_cell_summary()["rejections"] == ["route"], "broker probe failed")
            opencode = container.execute("/opt/solver/opencode", "--version").stdout.decode().strip()
            require(opencode == "opencode v2.5.1", "wrong opencode version")
            rg = (
                container.execute("/opt/solver/rg", "--version")
                .stdout.decode()
                .splitlines()[0]
                .strip()
            )
            require(bool(rg), "missing rg version")
            help_text = container.execute("/opt/solver/rw", "--help").stdout
            require(help_text.strip(), "missing rw help")
            container.execute(
                "sh", "-c", f"cat > {DUMMY_WORKDIR}/source/dummy.py", input=b"synthetic = 1\n"
            )
            container.execute(
                "sh", "-c", f"cat > {DUMMY_WORKDIR}/outside.txt", input=b"outside\n"
            )
            dummy_patch = container.collect_patch(
                DUMMY_WORKDIR, DUMMY_COLLECTOR.encode("utf-8"), 60
            )
            require(
                b"+synthetic = 1" in dummy_patch and b"outside.txt" not in dummy_patch,
                "dummy source/ patch capture failed",
            )

            # Verify --prompt-file -, --editable-root source, and arm flags without inference.
            def parse_probe(positional_dash, arm="rw-oneshot"):
                cmd = command(arm, budget, "/tmp/no-such-checkout", positional_dash)
                return container.execute(*cmd, input=b"Read dummy.\n", check=False, timeout=15)

            probe = parse_probe(False)
            positional_dash = b"No such file or directory" not in probe.stderr
            if positional_dash:
                probe = parse_probe(True)
            require(
                probe.returncode and b"No such file or directory" in probe.stderr,
                "rw stdin/--editable-root argument check failed",
            )
            loop_probe = parse_probe(positional_dash, "rw-loop")
            require(
                loop_probe.returncode and b"No such file or directory" in loop_probe.stderr,
                "rw hybrid/--editable-root argument check failed",
            )
            require(
                gate.get_cell_summary()["rejections"] == ["route"],
                "unexpected probe inference",
            )
            return dict(
                opencode=opencode,
                rg=rg,
                rw_help_sha256=broker.digest(help_text),
                rw_positional_dash=positional_dash,
                python=sys.version.split()[0],
                docker=output("docker", "version", "--format", "{{.Server.Version}}"),
                implementation={
                    str(p.relative_to(solver.parent)): sha(p)
                    for p in solver.parent.rglob("*")
                    if not p.is_symlink() and p.is_file()
                },
            )


def redact(value):
    if isinstance(value, dict):
        if re.search("reasoning|thinking|analysis", str(value.get("type", "")), re.I):
            return {"type": "reasoning", "redacted": True}
        return {
            key: redact(item)
            for key, item in value.items()
            if not re.search(
                r"reasoning(?!_tokens)|thinking|analysis|encrypted|authorization|"
                r"^token$|(?:access|refresh|auth)[_-]?token|api[_-]?key|secret|password|"
                r"raw[_-]?response",
                key,
                re.I,
            )
        }
    if isinstance(value, list):
        return [redact(item) for item in value]
    if isinstance(value, str):
        if value.lstrip().startswith(("{", "[")):
            try:
                nested = json.loads(value)
            except (ValueError, RecursionError):
                pass
            else:
                clean = redact(nested)
                if clean != nested:
                    return json.dumps(clean, ensure_ascii=False)
        value = re.sub(r"(?is)<(think|reasoning|analysis)>.*?(?:</\1>|$)", "[redacted]", value)
        return re.sub(
            r"(?i)(?:bearer\s+|\bsk-|(?:api[_-]?key|password|secret|token)\s*[:=]\s*)"
            r"[^\s,;]+",
            "[redacted]",
            value,
        )
    return value


def trajectory(directory, stdout, result):
    path = directory / "trajectory.jsonl"
    tests = directory / "public-tests.log"
    path.touch()
    tests.touch()
    counts = dict(commands=0, turns=0, rw_result_tool_calls=0)

    def log_checks(item):
        if isinstance(item, list):
            for child in item:
                log_checks(child)
        elif isinstance(item, dict):
            if item.get("type") in ("turn.completed", "step_finish"):
                counts["turns"] += 1
            if item.get("type") == "tool_use":
                part = item.get("part")
                if isinstance(part, dict) and part.get("tool") in ("shell", "bash", "execute"):
                    state = part.get("state")
                    if not isinstance(state, dict) or state.get("status") not in (
                        "in_progress",
                        "pending",
                        "running",
                    ):
                        counts["commands"] += 1
                        append(tests, part)
                    return
            if item.get("name", item.get("tool")) == "verify":
                append(tests, item)
            if item.get("verifyCmd"):
                counts["commands"] += 1
                append(
                    tests,
                    {
                        k: item.get(k)
                        for k in ("verifyCmd", "verifyOutput", "verifyMs", "verified")
                    },
                )
            if (
                "command" in item
                or "argv" in item
                or "test_command" in item
                or item.get("type") == "command_execution"
            ):
                if item.get("status") != "in_progress":
                    counts["commands"] += 1
                    append(tests, item)
                return
            for key, child in item.items():
                if key in ("checks", "verification", "public_tests", "verify", "test_output"):
                    append(tests, {key: child})
                log_checks(child)

    def record(data, kind):
        try:
            item = redact(json.loads(data))
        except (ValueError, RecursionError):
            # Unstructured CLI diagnostics may include arbitrary model text.
            item = {"redacted": True, "bytes": len(data), "sha256": broker.digest(data)}
        append(path, {"source": kind, "event": item})
        log_checks(item)
        if kind == "rw_result" and isinstance(item, dict):
            for key, camel in (
                ("tool_events", "toolEvents"),
                ("compaction_events", "compactionEvents"),
                ("edit_failures", "editFailures"),
                ("rollbacks", "rollbacks"),
            ):
                if key in item or camel in item:
                    counts[key] = item.get(key, item.get(camel))
            calls = item.get("tool_calls", item.get("toolCalls", 0))
            events = counts.get("tool_events", [])
            counts["rw_result_tool_calls"] = max(
                calls if type(calls) is int else 0,
                len(events) if isinstance(events, list) else 0,
            )

    for line in stdout.splitlines():
        record(line, "solver")
    if result:
        record(result, "rw_result")
    return counts


def event(out, name, **details):
    append(out / "events.jsonl", dict(timestamp=broker.now(), event=name, **details))


def error(out, cell, phase, cause):
    append(out / "errors.jsonl", dict(timestamp=broker.now(), **cell, phase=phase, cause=cause))


def directory(out, cell):
    return out / "results" / cell["arm"] / cell["id"]


SETUP_ERRORS = (OSError, RuntimeError, subprocess.SubprocessError, ValueError)


@contextlib.contextmanager
def provision(out, stats, task, cell, solver, receipts, route, version):
    # Catch only context entry failures. After yield, never provision another solver.
    with contextlib.ExitStack() as stack:
        for number in (1, 2):
            attempt = dict(attempt=number, started_at=broker.now())
            stats["setup_attempts"].append(attempt)
            start = time.monotonic()
            try:
                ready = stack.enter_context(isolated(task, cell, solver, receipts, route, version))
            except SETUP_ERRORS as exc:
                detail = dict(type=type(exc).__name__, message=redact(str(exc)))
                if stderr := getattr(exc, "stderr", None):
                    detail["stderr"] = redact(
                        stderr.decode(errors="replace") if isinstance(stderr, bytes) else stderr
                    )
                attempt.update(status="failed", error=detail, seconds=time.monotonic() - start)
                event(out, "setup_failed", **cell, **attempt)
                append(
                    out / "errors.jsonl",
                    dict(
                        timestamp=broker.now(),
                        **cell,
                        phase="setup",
                        cause="setup_" + detail["type"],
                        **attempt,
                    ),
                )
                if number == 2 or (receipts.exists() and receipts.stat().st_size):
                    raise
                receipts.unlink(missing_ok=True)
            else:
                attempt.update(status="ready", seconds=time.monotonic() - start)
                event(out, "setup_ready", **cell, **attempt)
                break
        yield ready


def tool_count(arm, summary, stats):
    if arm == "rw-oneshot":
        return 0
    if arm == "rw-loop":
        return max(summary["tool_calls"], stats.get("rw_result_tool_calls", 0))
    return summary["tool_calls"]


def solve(args, cell, task, solver, route, version):
    out = args.out
    dest = directory(out, cell)
    dest.mkdir(parents=True)
    patch = dest / "model.patch"
    receipts = dest / "requests.jsonl"
    isolation = stdout = result = b""
    gate = None
    started = time.monotonic()
    cpus, memory_mb = task_resources(task)
    cell_limits = dict(LIMITS, cpus=cpus, memory_mib=memory_mb)
    event(out, "setup", **cell)
    stats = dict(
        **cell,
        limits=cell_limits,
        status="frozen",
        started_at=broker.now(),
        setup_attempts=[],
        setup_seconds=0,
        seconds=0,
        solver_seconds=0,
        freeze_seconds=0,
    )
    t0 = None
    phase = "instruction"
    try:
        task_dir = args.science / "tasks" / f"task_{cell['id']}"
        instruction = (task_dir / "instruction.md").read_bytes()
        require(broker.digest(instruction) == task["instruction_sha256"], "instruction changed")
        collector_script, collector_timeout = load_collector(args.science, task)
        prompt = out / "prompts" / (cell["id"] + ".md")
        # All three arms for an ID share the frozen prompt.
        with OUTPUT_LOCK:
            if not prompt.exists():
                prompt.write_bytes(instruction)
        require(sha(prompt) == task["instruction_sha256"], "prompt changed")
        phase = "setup"
        workdir = task["workdir"]
        cmd = [
            workdir if part == WORKDIR_PLACEHOLDER else part
            for part in read(out / "configs/commands.json")[cell["arm"]]
        ]
        with provision(out, stats, task, cell, solver, receipts, route, version) as ready:
            container, gate, isolation, base = ready
            stats["base"] = base
            phase = "solver"
            t0 = time.monotonic()
            gate.deadline = t0 + SECONDS
            stats["disclosed_at"] = broker.now()
            event(out, "disclose", **cell)
            stats["setup_seconds"] = t0 - started
            try:
                proc = container.execute(
                    "python3",
                    "-I",
                    "-c",
                    WATCHDOG,
                    *cmd,
                    workdir=workdir if cell["arm"] == "stock" else "/tmp",
                    input=instruction,
                    timeout=SECONDS,
                    check=False,
                )
                stats["exit"] = proc.returncode
                stdout = proc.stdout
                tf = time.monotonic()
                stats["solver_seconds"] = tf - t0
                phase = "freeze"
                remaining = gate.deadline - tf
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(cmd, SECONDS)
                patch.write_bytes(
                    container.collect_patch(
                        workdir, collector_script, min(collector_timeout, remaining)
                    )
                )
                if proc.returncode == 124:
                    stats.update(status="task_failed", cause="command_limit")
                elif proc.returncode in (125, 126, 127) or (
                    proc.returncode and b"Error response from daemon" in proc.stderr
                ):
                    stats.update(status="infra_error", cause="solver_launch")
                elif proc.returncode and not patch.stat().st_size:
                    stats.update(status="task_failed", cause="solver_exit")
            except subprocess.TimeoutExpired as exc:
                if phase == "solver":
                    stdout = exc.stdout or b""
                stats.update(
                    status="task_failed",
                    cause="deadline" if time.monotonic() >= gate.deadline else "command_limit",
                )
            finally:
                if not patch.exists():
                    patch.write_bytes(b"")
                t1 = time.monotonic()
                stats["seconds"] = t1 - t0
                if not stats["solver_seconds"]:
                    stats["solver_seconds"] = t1 - t0
                stats["freeze_seconds"] = stats["seconds"] - stats["solver_seconds"]
                stats["frozen_at"] = broker.now()
                gate.stopping.set()
            phase = "collect"
            if cell["arm"] != "stock" and stats.get("cause") != "deadline":
                result = container.execute(
                    "cat", RW_RESULT_PATH, check=False, timeout=30
                ).stdout
    except SETUP_ERRORS as exc:
        stats.update(status="infra_error", cause=phase + "_" + type(exc).__name__)
        if t0 is None:
            stats["setup_seconds"] = time.monotonic() - started
    if not patch.exists():
        patch.write_bytes(b"")
    if not receipts.exists():
        receipts.touch()
    (dest / "isolation.log").write_bytes(isolation)
    stats.update(trajectory(dest, stdout, result))
    summary = gate.get_cell_summary() if gate else broker.summarize(lines(receipts))
    save(dest / "broker.json", summary)
    stats["turns"] = summary["calls"]
    stats["tool_calls"] = tool_count(cell["arm"], summary, stats)
    stats["patch_sha256"] = sha(patch)
    stats["requests_sha256"] = sha(receipts)
    if summary["infra_errors"]:
        stats.update(status="infra_error", cause=",".join(summary["infra_errors"]))
    if stats["status"] != "infra_error":
        if cell["arm"] == "rw-loop" and stats["tool_calls"] > broker.RW_LOOP_MAX_TOOL_CALLS:
            stats.update(status="task_failed", cause="tool_limit")
        elif stats["seconds"] > SECONDS:
            stats.update(status="task_failed", cause="deadline")
        elif summary["usage"]["total_tokens"] > broker.TOKEN_LIMIT:
            stats.update(status="task_failed", cause="token_limit")
        elif "call_limit" in summary["rejections"] or "token_limit" in summary["rejections"]:
            stats.update(status="task_failed", cause="generation_limit")
        elif not summary["calls"] or not patch.stat().st_size:
            stats.update(status="task_failed", cause=stats.get("cause", "missing_solution"))
    for rec in lines(receipts):
        if rec.get("pre_gen_retries"):
            for idx, att in enumerate(rec.get("attempts", []), 1):
                if att.get("error"):
                    append(
                        out / "errors.jsonl",
                        dict(
                            timestamp=rec.get("timestamp", broker.now()),
                            **cell,
                            phase="pre_gen_retry",
                            attempt=idx,
                            pre_gen_retries=rec["pre_gen_retries"],
                            cause=att["error"],
                            error_code=att.get("error_code"),
                            error_status=att.get("error_status"),
                            retry_wait_seconds=att.get("retry_wait_seconds"),
                        ),
                    )
    stats["total_seconds"] = time.monotonic() - started
    save(dest / "resources.json", stats)
    if stats.get("cause"):
        error(out, cell, "solve", stats["cause"])
    event(
        out,
        "frozen",
        **{
            k: v
            for k, v in stats.items()
            if k not in ("tool_events", "compaction_events", "edit_failures", "rollbacks")
        },
    )
    return dict(
        **cell,
        patch=sha(patch),
        requests=sha(receipts),
        resources=sha(dest / "resources.json"),
    )


def prepare_bundle(args, order, route, evidence, versions):
    version, receipt, effective, route_digest = evidence
    require((route.provider, route.endpoint_id, version) == CATALOG, "unexpected catalog route")
    commitment = read(args.kit / "commitment.json")
    out = args.out
    out.mkdir(parents=True, exist_ok=True)
    require(not any(out.iterdir()), "output must be empty for a fresh run")
    for folder in ("runner", "configs", "prompts"):
        (out / folder).mkdir()
    for name in SOURCE:
        shutil.copyfile(source_file(name), out / "runner" / name)
    if args.release:
        for name in RELEASE_FILES:
            shutil.copyfile(args.release / name, out / name)
    if args.freeze_dir and (args.freeze_dir / "prompts").is_dir():
        shutil.copytree(args.freeze_dir / "prompts", out / "prompts/templates")
    save(out / "route_pre.json", receipt)
    save(out / "configs/effective-route.json", effective)
    for name in ("lock.json", "ids.txt", "commitment.json", "order.json"):
        shutil.copyfile(args.kit / name, out / name)
    for log in ("requests", "events", "errors"):
        (out / (log + ".jsonl")).touch()
    save(out / "configs/opencode.json", OPENCODE_CONFIG)
    save(
        out / "configs/commands.json",
        {
            a: command(a, args.budget, WORKDIR_PLACEHOLDER, versions.get("rw_positional_dash", False))
            for a in ARMS
        },
    )
    save(
        out / "configs/dependencies.json",
        dict(**versions, host_dependencies="stdlib", kit_sha256=sha(args.kit / "SHA256SUMS")),
    )
    save(
        out / "pricing.json",
        dict(
            usd_per_million={k: v * 1_000_000 / broker.SCALE for k, v in broker.RATES.items()},
            context="standard short",
            actual_usd="null when unavailable from provider",
        ),
    )
    require(read(out / "order.json") == order, "schedule changed")
    manifest = dict(
        contract=CONTRACT,
        benchmark=BENCHMARK,
        started_at=broker.now(),
        rev=commitment["revision"],
        ids_sha256=commitment["sha256"]["ids.txt"],
        model=broker.MODEL,
        effort=broker.EFFORT,
        version=version,
        provider=route.provider,
        endpoint_id=route.endpoint_id,
        route_digest=route_digest,
        comparison_scope="route_matched",
        snapshot_unexposed_by_provider=True,
        service_tier="provider default",
        limits=LIMITS,
        budget=args.budget,
        concurrency=getattr(args, "concurrency", 1),
        attempts=1,
        pre_gen_retries=broker.PRE_GEN_MAX_RETRIES,
        transport_retries=broker.PRE_GEN_MAX_RETRIES,
        retry_wait_seconds=broker.PRE_GEN_RETRY_WAIT,
        replay="every raw solve and the first failure per arm in ids.txt order",
        environment=ENV,
        transport="stdio+UDS" if sys.platform == "darwin" else "UDS",
        locks={
            str(p.relative_to(out)): sha(p)
            for p in sorted(out.rglob("*"))
            if p.is_file() and p.suffix != ".jsonl"
        },
    )
    save(out / "manifest.json", manifest)
    script = out / "reproduce.sh"
    script.write_text(
        '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\n'
        "shasum -a 256 -c SHA256SUMS\n"
        'exec python3.12 -B runner/runner.py --grade-only --out "$PWD" '
        '--kit "${KIT:-' + str(args.kit) + '}" --science "${SCIENCE:-' + str(args.science) + '}"\n'
    )
    script.chmod(0o755)
    return manifest


def route_matches(out, manifest):
    pre = read(out / "route_pre.json")
    post = read(out / "route_post.json")
    effective = read(out / "configs/effective-route.json")
    return (
        pre.get("id") == broker.MODEL
        and pre.get("owned_by") == broker.PROVIDER
        and f"{broker.MODEL}@owned_by={pre['owned_by']}" == manifest["version"]
        and pre["route_digest"]
        == manifest["route_digest"]
        == "sha256:" + broker.canonical_digest(effective)
        and all(pre[key] == post.get(key) for key in ("id", "owned_by", "route_digest"))
    )


def ordered_map(workers, function, items):
    """Yield results in submission order, retaining the in-process serial path."""
    if workers == 1:
        yield from map(function, items)
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            yield from pool.map(function, items)


def freeze(args, tasks, order, solver, route, version):
    verify_implementation(args, args.out)

    def freeze_slot(slot):
        i, cell = slot
        with OUTPUT_LOCK:
            print(f"Freezing slot started {i}/{len(order)}", flush=True)
        result = solve(args, cell, tasks[cell["id"]], solver, route, version)
        with OUTPUT_LOCK:
            print(f"Freezing slot done {i}/{len(order)}", flush=True)
        return result

    cells = list(ordered_map(getattr(args, "concurrency", 1), freeze_slot, enumerate(order, 1)))
    # Preserve the exact bytes hashed by each broker, independent of completion order.
    with OUTPUT_LOCK, (args.out / "requests.jsonl").open("wb") as combined:
        for cell in order:
            combined.write((directory(args.out, cell) / "requests.jsonl").read_bytes())
    try:
        # Reload the local provider section so changes since preflight are observable.
        current = broker.load_route()
        require((current.provider, current.endpoint_id) == CATALOG[:2], "catalog route changed")
        post, receipt, _, _ = broker.attest_route_evidence(current)
    except Exception as exc:
        post = None
        receipt = dict(timestamp=broker.now(), error=type(exc).__name__)
    save(args.out / "route_post.json", receipt)
    if not route_matches(args.out, read(args.out / "manifest.json")):
        error(args.out, {}, "attestation", "unverified_route")
    frozen = dict(
        timestamp=broker.now(),
        version=post,
        cells=cells,
        route_post=sha(args.out / "route_post.json"),
        prompts=inventory(args.out / "prompts"),
        manifest=sha(args.out / "manifest.json"),
        requests=sha(args.out / "requests.jsonl"),
    )
    save(args.out / "frozen.json", frozen)
    event(args.out, "all_frozen", version=post, sha256=sha(args.out / "frozen.json"))


def verify_freeze(args, order):
    out = args.out
    frozen = read(out / "frozen.json")
    manifest = read(out / "manifest.json")
    require(manifest.get("contract") == CONTRACT, "wrong manifest contract")
    require(sha(out / "manifest.json") == frozen["manifest"], "manifest changed")
    require(sha(out / "route_post.json") == frozen["route_post"], "post attestation changed")
    require(inventory(out / "prompts") == frozen["prompts"], "frozen prompts changed")
    for name, expected in manifest["locks"].items():
        require(sha(out / name) == expected, f"locked file changed: {name}")
    ids, _ = kit_locks(args.kit)
    require(
        sha(out / "lock.json") == sha(args.kit / "lock.json")
        and sha(out / "ids.txt") == sha(args.kit / "ids.txt")
        and read(out / "order.json") == order == schedule(ids)
        and read(out / "configs/dependencies.json")["kit_sha256"]
        == sha(args.kit / "SHA256SUMS"),
        "kit or schedule changed",
    )
    require(len(frozen["cells"]) == len(order) == 3 * len(ids), "all patches must be frozen")
    merged = hashlib.sha256()
    for cell, entry in zip(order, frozen["cells"], strict=True):
        dest = directory(out, cell)
        require(all(entry[k] == cell[k] for k in ("id", "arm")), "freeze order changed")
        for key, name in (
            ("patch", "model.patch"),
            ("resources", "resources.json"),
            ("requests", "requests.jsonl"),
        ):
            require(sha(dest / name) == entry[key], f"frozen {key} changed")
        merged.update((dest / "requests.jsonl").read_bytes())
    require(
        merged.hexdigest() == frozen["requests"] == sha(out / "requests.jsonl"),
        "request ledger mismatch",
    )
    return manifest, frozen["version"] == manifest["version"] and route_matches(out, manifest)


def validate_grade(tmp, task, patch, revision):
    receipt = read(tmp / "receipt.json")
    reward = read(tmp / "verifier/reward.json")
    details = read(tmp / "verifier/details.json")
    require(
        receipt.get("contract") == CONTRACT
        and receipt.get("id") == task["id"]
        and receipt.get("commit") == revision
        and receipt.get("verifier_image_digest") == task["verifier_manifest"]
        and receipt.get("patch_sha256") == sha(patch)
        and receipt.get("patch_received") is True
        and receipt.get("exit") == 0,
        "transport",
    )
    require(
        type(reward.get("reward")) is int
        and reward["reward"] in (0, 1)
        and reward["reward"] == receipt.get("reward"),
        "reward",
    )
    require(
        isinstance(details, dict) and details.get("patch_sha256") == receipt["patch_sha256"],
        "details",
    )
    require(
        all((tmp / name).is_file() and not (tmp / name).is_symlink() for name in ARTIFACTS),
        "missing verifier artifacts",
    )
    return reward["reward"]


def grade(args, task, cell, *, replay=False):
    dest = directory(args.out, cell)
    patch = dest / "model.patch"
    target = dest / "replay" if replay else dest
    phase = "replay" if replay else "grade"
    started = time.monotonic()
    reward = None
    grade_timeout = max(1920, int(task.get("verifier_timeout_sec", 1800)) + 120)
    for attempt in range(2):
        # grade.py requires a nonexistent output directory. Only the patch
        # crosses the boundary, never the solver's checkout or its transcript.
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "grade"
            try:
                require(sha(patch) == read(dest / "resources.json")["patch_sha256"], "patch changed")
                run(
                    "python3.12",
                    "-B",
                    args.kit / "grade.py",
                    args.science,
                    task["id"],
                    patch,
                    work,
                    timeout=grade_timeout,
                )
                reward = validate_grade(
                    work, task, patch, read(args.kit / "commitment.json")["revision"]
                )
            except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, KeyError) as exc:
                error(args.out, cell, phase, f"attempt_{attempt + 1}_{type(exc).__name__}")
            finally:
                for name in ARTIFACTS:
                    source = work / name
                    if source.is_file() and not source.is_symlink():
                        (target / name).parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(source, target / name)
            if reward is not None:
                break
    elapsed = time.monotonic() - started
    event(args.out, phase, **cell, seconds=elapsed, reward=reward, attempts=attempt + 1)
    return reward, elapsed


def row_for(out, cell, manifest, revision_ok, reward):
    dest = directory(out, cell)
    stats = read(dest / "resources.json")
    records = lines(dest / "requests.jsonl")
    summary = broker.summarize(records)
    keys = ("model", "effort", "provider", "endpoint_id", "version")
    route = {k: manifest[k] for k in keys}
    issues = []
    if not revision_ok or any(
        any(record[k] != v for k, v in {**route, **cell}.items()) for record in records
    ):
        issues.append("unverified_route")
    for record in records:
        attempts = record["attempts"]
        if (
            broker.aggregate(a["usage"] for a in attempts) != record["usage"]
            or sum(a["generated"] for a in attempts) != record["calls"]
            or sum(a["tool_calls"] for a in attempts) != record["tool_calls"]
            or broker.price(record["usage"]) != record["normalized_usd"]
        ):
            issues.append("unreconciled_request")
        for a in attempts:
            if a.get("raw_usage") and broker.normalize(a["raw_usage"])[1] != a["usage"]:
                issues.append("unreconciled_usage")
            if a["generated"] and (
                a.get("response_model") != broker.MODEL
                or not a.get("request_id")
                or a.get("response_effort", broker.EFFORT) != broker.EFFORT
            ):
                issues.append("unverified_response")
    if summary != read(dest / "broker.json") or summary["infra_errors"]:
        issues.append("broker_error")
    if stats["status"] == "infra_error" or reward is None:
        issues.append("solver_or_verifier_infrastructure")
    if issues:
        error(out, cell, "audit", ",".join(sorted(set(issues))))
    elif stats["status"] == "frozen" and reward == 0:
        error(out, cell, "grade", "verifier_reward_zero")
    effective = int(not issues and stats["status"] == "frozen" and reward == 1)
    status = "infra_error" if issues else ("resolved" if effective else "task_failed")
    calls = tool_count(cell["arm"], summary, stats)
    cause = stats.get("cause") or (
        ",".join(sorted(set(issues)))
        if issues
        else "verifier_reward_zero" if reward == 0 else None
    )
    if cell["arm"] == "rw-loop" and calls > broker.RW_LOOP_MAX_TOOL_CALLS:
        cause, effective = "tool_limit", 0
        if not issues:
            status = "task_failed"
    return dict(
        **cell,
        **route,
        comparison_scope=manifest["comparison_scope"],
        tool_calls=calls,
        pre_gen_retries=summary["pre_gen_retries"],
        cause=cause,
        actual_usd=summary["actual_usd"],
        usage_complete=summary["usage_complete"],
        normalized_usd=summary["normalized_usd"],
        snapshot_unexposed_by_provider=manifest["snapshot_unexposed_by_provider"],
        status=status,
        reward=effective,
        calls=summary["calls"],
        seconds=stats["seconds"],
        usage=summary["usage"],
    )


def replay_cells(ids, rewards):
    chosen = []
    for arm in ARMS:
        failure = False
        for ident in ids:
            reward = rewards[arm, ident]
            if reward == 1 or (reward == 0 and not failure):
                chosen.append(dict(arm=arm, id=ident))
                failure |= reward == 0
    return chosen


def checksums(out):
    with (out / "SHA256SUMS").open("w") as sums:
        for path in sorted(out.rglob("*")):
            if path.is_file() and path != out / "SHA256SUMS":
                print(sha(path), " " + path.relative_to(out).as_posix(), file=sums)


def grade_all(args, ids, tasks, order):
    out = args.out
    verify_implementation(args, out)
    manifest, revision_ok = verify_freeze(args, order)
    results, rewards, times = {}, {}, {}
    terminal_tiers = set()
    workers = min(getattr(args, "concurrency", 1), 4)

    def grade_cells(cells, *, replay=False):
        def grade_cell(cell):
            return grade(args, tasks[cell["id"]], cell, replay=replay)

        return zip(cells, ordered_map(workers, grade_cell, cells), strict=True)

    event(out, "grading_started")
    for cell, (reward, elapsed) in grade_cells(order):
        key = cell["arm"], cell["id"]
        rewards[key] = reward
        times[key] = dict(verifier_seconds=elapsed, replay_seconds=0)
        results[key] = row_for(out, cell, manifest, revision_ok, reward)
        terminal_tiers.update(
            broker.summarize(lines(directory(out, cell) / "requests.jsonl"))["service_tiers"]
        )
    for cell, (replay, elapsed) in grade_cells(replay_cells(ids, rewards), replay=True):
        key = cell["arm"], cell["id"]
        times[key]["replay_seconds"] = elapsed
        if replay != rewards[key]:
            error(out, cell, "replay", "reward_mismatch")
            results[key].update(status="infra_error", reward=0)
    if len(terminal_tiers) > 1:
        error(out, {}, "audit", "service_tier_changed")
        for row in results.values():
            row.update(status="infra_error", reward=0)
    runs = out / "runs.jsonl"
    runs.write_bytes(b"")
    for cell in order:
        key = cell["arm"], cell["id"]
        row = results[key]
        append(runs, row)
        dest = directory(out, row)
        stats = read(dest / "resources.json")
        phases = times[key]
        save(
            dest / "timing.json",
            dict(
                **phases,
                setup_seconds=stats["setup_seconds"],
                seconds=row["seconds"],
                total_seconds=stats["total_seconds"] + sum(phases.values()),
            ),
        )
    verify_freeze(args, order)
    proc = run("python3.12", "-B", args.kit / "score.py", runs, check=False)
    verify_implementation(args, out)
    complete = proc.returncode == 0 and all(r["status"] != "infra_error" for r in results.values())
    if complete:
        summary = json.loads(proc.stdout)
        require(summary["contract"] == CONTRACT, "scorer contract mismatch")
        (out / "summary.json").write_bytes(proc.stdout)
    else:
        summary = dict(
            contract=CONTRACT,
            benchmark=BENCHMARK,
            model=manifest["model"],
            effort=manifest["effort"],
            provider=manifest["provider"],
            endpoint_id=manifest["endpoint_id"],
            version=manifest["version"],
            comparison_scope=manifest["comparison_scope"],
            snapshot_unexposed_by_provider=manifest["snapshot_unexposed_by_provider"],
            provisional="INCOMPLETE",
            infra_errors=sum(r["status"] == "infra_error" for r in results.values()),
            scorer_exit=proc.returncode,
        )
        save(out / "summary.json", summary)
        error(out, {}, "score", "incomplete_or_invalid_receipts")
    metrics = {}
    for arm in ARMS:
        receipts = [
            read(directory(out, r) / "broker.json")
            for r in results.values()
            if r["arm"] == arm
        ]
        actual = [receipt["actual_usd"] for receipt in receipts]
        usage = broker.aggregate(r["usage"] for r in receipts)
        solves = sum(r["reward"] for r in results.values() if r["arm"] == arm)
        metrics[arm] = dict(
            usage_complete=all(r["usage_complete"] for r in receipts),
            actual_usd=sum(actual) if None not in actual else None,
            normalized_usd=broker.price(usage),
            tokens=usage["total_tokens"],
            tokens_per_solve=usage["total_tokens"] / solves if solves else None,
            normalized_usd_per_solve=broker.price(usage) / solves if solves else None,
        )
    save(out / "costs.json", metrics)
    event(out, "graded", provisional=summary["provisional"])
    checksums(out)
    return complete


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kit", type=Path, required=True)
    parser.add_argument("--science", type=Path, default=EVAL / "science")
    parser.add_argument("--freeze-dir", type=Path)
    parser.add_argument("--release", type=Path)
    parser.add_argument("--opencode-bin", type=Path, default=EVAL / "solver-bin/opencode")
    parser.add_argument("--rg-bin", type=Path, default=EVAL / "solver-bin/rg")
    parser.add_argument("--rw-bin", type=Path, default=EVAL / "solver-bin/rw")
    parser.add_argument("--out", type=Path, default=Path("/tmp/rw-swe-science-submission"))
    parser.add_argument("--budget", type=int, default=12000)
    parser.add_argument("--concurrency", type=int, choices=range(1, 9), default=1,
                        help="parallel cells (default 1, grading and replay capped at 4)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--preflight-only", action="store_true")
    mode.add_argument("--grade-only", action="store_true")
    return parser.parse_args(argv)


def cli():
    args = parse_args()
    for name in ("kit", "science", "opencode_bin", "rg_bin", "rw_bin", "out"):
        setattr(args, name, getattr(args, name).absolute())
    for name in ("freeze_dir", "release"):
        if getattr(args, name) is not None:
            setattr(args, name, getattr(args, name).absolute())
    if not args.release and (args.kit.parent / "implementation-freeze.json").is_file():
        args.release = args.kit.parent
    require(args.budget > 0, "budget must be positive")
    ids, tasks = locks(args)
    order = schedule(ids)
    if not args.grade_only:
        route = broker.load_route()
        require((route.provider, route.endpoint_id) == CATALOG[:2], "unexpected catalog route")
        evidence = broker.attest_route_evidence(route)
        version = evidence[0]
        require((route.provider, route.endpoint_id, version) == CATALOG, "unexpected catalog route")
        with stage(args) as solver:
            versions = preflight(tasks[ids[0]], solver, route, version, args.budget)
            with OUTPUT_LOCK:
                print("Preflight passed", version, versions["opencode"], flush=True)
            if args.preflight_only:
                return 0
            prepare_bundle(args, order, route, evidence, versions)
            freeze(args, tasks, order, solver, route, version)
    return 0 if grade_all(args, ids, tasks, order) else 1


if __name__ == "__main__":
    try:
        sys.exit(cli())
    except RuntimeError as exc:
        sys.exit(str(exc))
    except Exception as exc:
        # Third-party exception messages may include credentials or request text.
        sys.exit("Supervisor stopped: " + type(exc).__name__)
