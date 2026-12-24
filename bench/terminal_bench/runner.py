"""Terminal-Bench challenge supervisor. Use a new --out directory per run."""

import argparse
import ast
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
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath

if __name__ == "__main__":
    sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
LIB = HERE if (HERE / "broker.py").is_file() else HERE.parent / "swe_race"
sys.path.insert(0, str(LIB))
try:
    import broker
    import uds_bridge
finally:
    sys.path.pop(0)

PUBLIC = Path("/tmp/rw-challenger-v5/public")
BIN = Path("/tmp/rw-swe-race-eval/solver-bin")
if LIB == HERE and (HERE.parent / "solvers").is_dir():
    BIN = HERE.parent / "solvers"
MODEL = "gpt-6.3-astra"
VERSION = MODEL + "@created=1797033600"
PROFILE = broker.Profile(
    model=MODEL, provider="cliproxyapi", effort="medium", stock_client="codex",
    max_calls=24, max_tool_calls=48, token_limit=1_500_000,
    rates=dict(uncached=8000, cached=400, cache_write=8000, output=40000, thinking=40000),
    strict_token_ceiling=True,
    reject_duplicate_generated=True,
)
ROUTE = dict(model=MODEL, provider=PROFILE.provider, effort=PROFILE.effort,
             endpoint_id="http://127.0.0.1:8317/v1", version=VERSION,
             comparison_scope="route_matched", snapshot_unexposed_by_provider=True, concurrency=4)
CAPS = {"stock": 100, "rw-loop": PROFILE.max_calls}
SECONDS = 1200
IMAGE = re.compile(r"sha256:[0-9a-f]{64}")
LOG_LOCK = threading.Lock()
RESULT = "/tmp/rw_sol_tmp/rw_result.json"
HOME = "/tmp/rw_sol_home"
HELPER_NAME = "rw-guest-helper"
HELPER = "/opt/rw-transport/" + HELPER_NAME
ENV = dict(HOME=HOME, CODEX_HOME=HOME + "/.codex", XDG_CONFIG_HOME="/tmp/rw_sol_xdg",
           XDG_DATA_HOME="/tmp/rw_sol_data", XDG_CACHE_HOME="/tmp/rw_sol_cache",
           XDG_STATE_HOME="/tmp/rw_sol_home/state", XDG_RUNTIME_DIR="/tmp/rw_sol_home/run",
           TMPDIR="/tmp/rw_sol_tmp")
UNSET = ("HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY FTP_PROXY http_proxy https_proxy "
         "all_proxy no_proxy ftp_proxy OPENAI_API_KEY CODEX_API_KEY OPENAI_BASE_URL "
         "ANTHROPIC_API_KEY GEMINI_API_KEY GOOGLE_API_KEY CLIPROXYAPI_API_KEY").split()
def build_config(model, effort="medium"):
    return f"""model = "{model}"
model_provider = "cliproxyapi"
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

[model_providers.cliproxyapi]
name = "CLIPROXYAPI"
base_url = "http://127.0.0.1:18080/v1"
wire_api = "responses"
experimental_bearer_token = "broker-managed"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 1200000
"""


CONFIG = build_config(MODEL, PROFILE.effort)


def active_spec(commitment=None):
    if not commitment:
        return MODEL, VERSION, PROFILE, dict(ROUTE), CONFIG
    model = commitment.get("model", MODEL)
    version = commitment.get("version", VERSION)
    effort = commitment.get("effort", PROFILE.effort)
    provider = commitment.get("provider", PROFILE.provider)
    endpoint = commitment.get("endpoint_id", ROUTE["endpoint_id"])
    rates_list = commitment.get("rates_nano_usd")
    if isinstance(rates_list, list) and len(rates_list) == 3:
        unc, cac, out = rates_list
        rates = dict(uncached=unc, cached=cac, cache_write=unc, output=out, thinking=out)
    else:
        rates = dict(PROFILE.rates)
    budgets = commitment.get("budgets") or {}
    rw_b = budgets.get("rw_loop") or {}
    max_calls = rw_b.get("max_generations", PROFILE.max_calls)
    max_tools = rw_b.get("max_tool_calls", PROFILE.max_tool_calls)
    token_limit = budgets.get("logical_tokens", PROFILE.token_limit)
    prof = broker.Profile(
        model=model, provider=provider, effort=effort, stock_client="codex",
        max_calls=max_calls, max_tool_calls=max_tools, token_limit=token_limit,
        rates=rates, strict_token_ceiling=True, reject_duplicate_generated=True,
    )
    route = dict(
        model=model, provider=provider, effort=effort, endpoint_id=endpoint,
        version=version,
        comparison_scope=commitment.get("comparison_scope", "route_matched"),
        snapshot_unexposed_by_provider=commitment.get("snapshot_unexposed_by_provider", True),
        concurrency=commitment.get("concurrency", 4),
    )
    return model, version, prof, route, build_config(model, effort)


def apply_spec(commitment):
    global MODEL, VERSION, PROFILE, ROUTE, CONFIG, CAPS
    MODEL, VERSION, PROFILE, ROUTE, CONFIG = active_spec(commitment)
    stock_caps = (commitment.get("budgets") or {}).get("stock", {}).get("max_generations", 100)
    CAPS = {"stock": stock_caps, "rw-loop": PROFILE.max_calls}


def command(arm, budget, workdir):
    if arm == "stock":
        return ["/opt/solver/codex", "exec", "--skip-git-repo-check", "--ephemeral", "--json",
                "--color", "never", "-m", MODEL, "-c", f'model_reasoning_effort="{PROFILE.effort}"', "-c",
                'web_search="disabled"', "-c", 'approval_policy="never"', "-c",
                'sandbox_mode="danger-full-access"', "-C", workdir, "-"]
    if arm != "rw-loop":
        raise ValueError("invalid arm")
    return ["/opt/solver/rw", "run", "--prompt-file", "-", "--repo", workdir,
            "--mode", "auto", "--budget", str(budget), "--hybrid", "--terminal-mode",
            "--max-turns", str(PROFILE.max_calls), "--max-tool-calls", str(PROFILE.max_tool_calls), "--keep-failed",
            "--responses-url", "http://127.0.0.1:18080/v1/responses",
            "--model", MODEL, "--reasoning-effort", PROFILE.effort, "--result-json", RESULT]


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def read(path):
    return json.loads(path.read_bytes(), object_pairs_hook=broker.unique_object)


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True, allow_nan=False) + "\n")


def log(args, stream, **fields):
    with LOG_LOCK, (args.out / (stream + ".jsonl")).open("a") as f:
        print(json.dumps({"utc": broker.now(), **fields}), file=f)


def run(*cmd, timeout=180, check=True, **kw):
    return subprocess.run(cmd, capture_output=True, check=check, timeout=timeout, **kw)


def docker(*cmd, **kw):
    return run("docker", *cmd, **kw).stdout.decode().strip()


def kit(args, script, *cmd, timeout=2100, **kw):
    try:
        return run(sys.executable, "-B", args.public / script, *cmd, "--lock", args.lock,
                   timeout=timeout, **kw).stdout
    except subprocess.CalledProcessError as exc:
        log(args, "errors", phase=script, exit=exc.returncode,
            stderr=exc.stderr.decode(errors="replace")[-4096:])
        raise


def preload(args, key, *mode):
    env = os.environ.copy()
    if args.proxy:
        env["HTTPS_PROXY"] = args.proxy
    kit(args, "preload.py", key, "--cache", args.cache, *mode, env=env)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("unexpected route redirect")


def verify_route(path, expected=None):
    evidence = dict(utc=broker.now(), verified=False)
    try:
        route = broker.load_route(provider=PROFILE.provider)
        require(route.provider == PROFILE.provider and route.endpoint_id == ROUTE["endpoint_id"]
                and route.settings.get("proxy_provider", PROFILE.provider) == PROFILE.provider,
                "route mismatch")
        client = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        req = urllib.request.Request(route.endpoint_id + "/models/" + MODEL, headers=route.headers)
        with client.open(req, timeout=10) as response:
            meta = json.load(response, object_pairs_hook=broker.unique_object)
        expected_created = int(VERSION.rsplit("@created=", 1)[1]) if "@created=" in VERSION else None
        require(meta["id"] == MODEL and meta["owned_by"] == "openai"
                and type(meta["created"]) is int
                and (expected_created is None or meta["created"] == expected_created),
                "catalog mismatch")
        # Also capture the shared broker's sanitized build and local forwarder identity.
        version, receipt, effective, digest = broker.attest_route_evidence(
            route, MODEL, PROFILE.provider)
        evidence.update(version=version, receipt=receipt, effective=effective, route_digest=digest)
        require(version == VERSION and receipt["created"] == meta["created"]
                and receipt["owned_by"] == meta["owned_by"] and receipt["id"] == MODEL
                and (expected is None or digest == expected), "route drift")
        evidence["verified"] = True
        return route, digest
    finally:
        save(path, evidence)


def sources(args):
    items = {"rw": args.rw_bin, "codex": args.codex_bin, "rg": args.rg_bin,
             "uds_bridge.py": Path(uds_bridge.__file__)}
    host = getattr(args, "codex_host_bin", None)
    if host is not None and Path(host).is_file():
        items["codex-code-mode-host"] = Path(host)
    return items


def contract_version(public, commitment):
    version = commitment.get("contract")
    scorer = public / "score.py"
    if version is None and scorer.is_file():
        # ROUTE also contains expressions. Read only its literal contract field.
        for node in ast.parse(scorer.read_bytes()).body:
            if (isinstance(node, ast.Assign) and isinstance(node.value, ast.Dict)
                    and any(isinstance(t, ast.Name) and t.id == "ROUTE" for t in node.targets)):
                for key, value in zip(node.value.keys, node.value.values):
                    if isinstance(key, ast.Constant) and key.value == "contract":
                        version = ast.literal_eval(value)
    if version is None:
        return "5.0"
    require(isinstance(version, str) and re.fullmatch(r"[0-9]+\.[0-9]+", version),
            "invalid contract")
    return version


def implementation(args):
    items = {"runner/runner.py": Path(__file__), "runner/broker.py": Path(broker.__file__),
             "runner/helper/main.rs": HERE / "helper/main.rs",
             "runner/helper/BUILD.sh": HERE / "helper/BUILD.sh",
             "solvers/" + HELPER_NAME: args.guest_helper}
    for name, path in sources(args).items():
        items[("runner/" if name == "uds_bridge.py" else "solvers/") + name] = path
    return items


def verify_freeze(args):
    commitment = read(args.public / "commitment.json")
    require(commitment.get("provider") == "cliproxyapi"
            and commitment.get("endpoint_id") == "http://127.0.0.1:8317/v1"
            and commitment.get("comparison_scope") == "route_matched"
            and commitment.get("snapshot_unexposed_by_provider") is True
            and commitment.get("concurrency") == 4
            and isinstance(commitment.get("model"), str) and commitment["model"].startswith("gpt-")
            and isinstance(commitment.get("version"), str) and "@created=" in commitment["version"],
            "wrong challenge")
    apply_spec(commitment)
    route = dict(ROUTE, contract=contract_version(args.public, commitment))
    require(args.guest_helper.is_file(), "missing rw-guest-helper, supply --guest-helper")
    files = {str(p.resolve()): sha(p) for p in implementation(args).values()}
    helper_sha = files[str(args.guest_helper.resolve())]
    require(files[str(args.codex_bin.resolve())] == commitment["stock_sha256"], "stock binary changed")
    host_sha = commitment.get("stock_host_sha256")
    if host_sha:
        require(files.get(str(args.codex_host_bin.resolve())) == host_sha, "stock host changed")
    freeze = args.lock / "implementation-freeze.json"
    if args.freeze or ((args.smoke or args.preflight_only) and not freeze.exists()):
        # A pre-activation inventory is never accepted for an official run.
        inventory = dict(files=files, route=route, pre_activation=True, guest_helper_sha256=helper_sha,
                         stock_sha256=commitment["stock_sha256"],
                         manifest_sha256=sha(args.public / "SHA256SUMS"))
        if host_sha:
            inventory["stock_host_sha256"] = host_sha
        return inventory
    doc = read(freeze)
    activation = read(args.lock / "activation.json")
    require(activation["sha256"][freeze.name] == sha(freeze)
            and activation["commitment_sha256"] == sha(args.public / "commitment.json")
            and doc["manifest_sha256"] == sha(args.public / "SHA256SUMS")
            and doc["route"] == route and doc["stock_sha256"] == commitment["stock_sha256"],
            "activation changed")
    # activate.py binds --stock independently of the --implementation list.
    frozen = {str(args.codex_bin.resolve()): doc["stock_sha256"], **doc["files"]}
    if host_sha:
        require(doc["stock_host_sha256"] == host_sha, "stock host mismatch")
        frozen.setdefault(str(args.codex_host_bin.resolve()), host_sha)
    if "implementation_sha256" in doc:
        encoded = json.dumps(doc["files"], sort_keys=True, separators=(",", ":")).encode()
        require(broker.digest(encoded) == doc["implementation_sha256"], "implementation digest changed")
    require(files.items() <= frozen.items(), "runtime inputs not frozen")
    for name, digest in doc["files"].items():
        p = Path(name)
        require(p.is_file() and not p.is_symlink() and sha(p) == digest, "frozen input changed")
    # Older activators bind the helper through files only. Enrich the run copy.
    require(doc.get("guest_helper_sha256", helper_sha) == helper_sha, "helper digest changed")
    return dict(doc, guest_helper_sha256=helper_sha)


def freeze_bundle(args, freeze):
    """Stage a self-contained --implementation directory for the kit's activate.py."""
    files = {}
    for name, source in implementation(args).items():
        dest = args.out / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
        digest = sha(dest)
        require(digest == freeze["files"][str(source.resolve())], "staging mismatch")
        dest.chmod(0o444 if dest.suffix in (".rs", ".py") else 0o555)
        files[str(dest.resolve())] = digest
    save(args.out / "implementation-freeze.json", dict(freeze, files=files))
    save(args.out / "manifest.json", dict(route=freeze["route"],
         guest_helper_sha256=freeze["guest_helper_sha256"],
         freeze_sha256=sha(args.out / "implementation-freeze.json")))


def schedule(args):
    c = read(args.public / "commitment.json")
    if args.smoke or args.preflight_only:
        p = args.public / "smoke.json"
        require(sha(p) == c["smoke_sha256"], "smoke mismatch")
        return {"smoke": read(p)}, [dict(slot=i, wave=0, arm=arm, task_id="smoke")
                                    for i, arm in enumerate(CAPS)]
    for key in ("lock", "ids"):
        file = "lock.json" if key == "lock" else "ids.txt"
        require(sha(args.lock / file) == c[key + "_sha256"], "lock mismatch")
    if "order_sha256" in c:
        require(sha(args.lock / "order.json") == c["order_sha256"], "schedule digest changed")
    tasks = read(args.lock / "lock.json")["tasks"]
    prefix = c.get("order_prefix") or f"rw-v{contract_version(args.public, c)}-order:"
    ids = sorted(tasks, key=lambda k: broker.digest((prefix + k).encode()))
    order = read(args.lock / "order.json")
    expected = [dict(slot=i*2+j, wave=i//2, task_id=key, arm=arm)
                for i, key in enumerate(ids)
                for j, arm in enumerate(list(CAPS)[::1 if i % 2 == 0 else -1])]
    require(len(ids) == 8 and ids == (args.lock / "ids.txt").read_text().splitlines()
            and order == expected, "invalid schedule")
    return tasks, order


def check_mounts(task, mounts=()):
    roots = [PurePosixPath(m["Destination"]) for m in mounts]
    for name in task["artifacts"]:
        p = PurePosixPath(name)
        require(p.root == "/" and ".." not in p.parts and len(p.parts) > 1
                and not str(p).startswith(("/opt/solver", "/opt/rw-transport", "/run/broker", "/tmp/rw_sol_"))
                and not any(p.is_relative_to(q) or q.is_relative_to(p) for q in roots),
                "unsafe artifact path or mount")


def flags(task):
    mem = str(task["memory_mb"]) + "m"
    return ["--pull=never", "--platform=linux/amd64", "--network=none",
            "--cpus=" + str(task["cpus"]), "--memory=" + mem, "--memory-swap=" + mem,
            "--pids-limit=512"]


def guest(cid, workdir, *cmd):
    unset = " ".join("-u " + k for k in UNSET)
    return ["docker", "exec", "-i", "-w", workdir, cid, "/bin/sh", "-c",
            f'exec env {unset} PATH="/opt/solver:$PATH" "$@"', "env",
            *(f"{k}={v}" for k, v in ENV.items()), *cmd]


# Pick one implementation for both relay and watchdog before starting either.
PROBE = f"""
if command -v python3 >/dev/null 2>&1 &&
   python3 -I -c 'import socket,os; import socketserver, ctypes, subprocess, sys; assert sys.version_info >= (3, 6)' >/dev/null 2>&1; then
    command -v python3
else
    test -x {HELPER} || exit 1
    echo static-musl-helper
fi
"""

SETUP = r"""
set -eu
for path in /tests /var/run/docker.sock /run/docker.sock; do
    [ ! -e "$path" ] && [ ! -L "$path" ] || exit 1
done
set -- /sys/class/net/*
[ "$#" = 1 ] && [ "$1" = /sys/class/net/lo ] || exit 1
umask 077
mkdir "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$TMPDIR" /tmp/rw_sol_broker
mkdir "$CODEX_HOME" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR"
cat > "$CODEX_HOME/config.toml"
""" + PROBE


def transport_mode(py):
    return "python3" if py else "static-musl-helper"


# Keep the agent's stdin untouched. Adopt orphaned descendants on Linux so
# detaching a shell does not reset its command budget or leave it writing later.
WATCHDOG = r"""
import ctypes, os, signal, subprocess, sys, time
ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)
deadline = time.monotonic() + max(0, float(sys.argv[1]) - time.time())
solver = subprocess.Popen(sys.argv[2:], start_new_session=True)
started = {}
def is_solver_runtime(pid):
    if pid == solver.pid:
        return True
    if sys.argv[2] != '/opt/solver/codex' or pid not in children.get(solver.pid, ()):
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
    started = {pid: started.get(pid, now) for pid in queue if not is_solver_runtime(pid)}
    wall = now >= deadline
    if rc is not None or wall or any(now - stamp >= 600 for stamp in started.values()):
        for pid in queue:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if rc is None:
            solver.wait()
            sys.exit(142 if wall else 124)
        sys.exit(rc if rc >= 0 else 128 - rc)
    time.sleep(min(0.2, deadline - now))
"""


def close_bridge(proc):
    if proc.poll() is None:
        proc.kill()
    proc.wait(timeout=10)
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        stream.close()


def bridge(stack, cid, py, sock, relay=False):
    launch = [py, "-I", "-u", "/opt/solver/uds_bridge.py"] if py else [HELPER, "bridge"]
    proc = subprocess.Popen(
        guest(cid, "/tmp", *launch,
              "--socket", sock, *(["--relay"] if relay else [])),
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    stack.callback(close_bridge, proc)
    with selectors.DefaultSelector() as ready:
        ready.register(proc.stderr, selectors.EVENT_READ)
        require(ready.select(30) and proc.stderr.readline().strip() == b"READY",
                "broker bridge not ready")
    return proc


class ChallengeBroker(broker.Broker):
    """Keep challenge identity separate from the attested model version."""

    def __init__(self, *args, contract, **kwargs):
        super().__init__(*args, **kwargs)
        self.contract = contract

    def get_cell_summary(self):
        return dict(super().get_cell_summary(), contract=self.contract)


@contextlib.contextmanager
def provision(task, cell, solver, route, dest):
    check_mounts(task)
    parent = task["environment"]["id"]
    require(IMAGE.fullmatch(parent), "unsealed parent")
    wd = docker("image", "inspect", "--format", "{{.Config.WorkingDir}}", parent) or "/app"
    require(wd.startswith("/"), "invalid workdir")
    vm = sys.platform == "darwin"
    with contextlib.ExitStack() as stack:
        tmp = Path(stack.enter_context(tempfile.TemporaryDirectory(dir="/tmp", prefix="tb-")))
        links = stack.enter_context(contextlib.ExitStack())
        sock = tmp / "broker.sock"
        gate = links.enter_context(ChallengeBroker(
            sock, cell["arm"], dest / "requests.jsonl", task_id=cell["task_id"],
            contract=cell["contract"],
            route=route, version=VERSION, profile=PROFILE, max_calls=CAPS[cell["arm"]]))
        # Deny all attempts during provisioning and preflight.
        gate.deadline = 0.001
        mounts = ["-v", f"{solver}:/opt/solver:ro",
                  "-v", f"{solver.parent / HELPER_NAME}:{HELPER}:ro"]
        if not vm:
            sock.chmod(0o666)
            mounts += ["-v", f"{sock}:/run/broker/broker.sock:ro"]
        name = "tb-" + uuid.uuid4().hex
        try:
            cid = docker("run", "-d", "--name", name, *flags(task), *mounts,
                         "--entrypoint", "/bin/sh", parent, "-c", "sleep 3600")
            require(re.fullmatch("[0-9a-f]{64}", cid), "invalid container ID")
        except BaseException:
            docker("rm", "-fv", name, check=False)
            raise
        stack.callback(docker, "rm", "-fv", cid)
        require(docker("inspect", "--format", "{{.Image}}", cid) == parent, "wrong parent")
        actual = json.loads(docker("inspect", "--format", "{{json .Mounts}}", cid))
        check_mounts(task, actual)
        require(any(m["Destination"] == HELPER and m["RW"] is False for m in actual),
                "missing read-only transport mount")
        py = run(*guest(cid, "/tmp", "/bin/sh", "-c", SETUP),
                 input=CONFIG.encode() if cell["arm"] == "stock" else b"").stdout.decode().strip()
        if py == "static-musl-helper":
            py = None
        else:
            require(py.startswith("/"), "invalid transport probe")
        target = "/tmp/rw_sol_broker/broker.sock" if vm else "/run/broker/broker.sock"
        processes = []
        if vm:
            relay = bridge(links, cid, py, target, relay=True)
            processes.append(relay)
            thread = threading.Thread(target=uds_bridge.relay_host, daemon=True,
                                      args=(sock, relay.stdout, relay.stdin))
            thread.start()
            # Join after the relay process has been terminated, including
            # setup failures where the solver was never released.
            stack.callback(thread.join, 10)
            stack.callback(links.close)
        processes.append(bridge(links, cid, py, target))
        yield cid, wd, py, gate, links, processes


def setup(args, stack, task, cell, solver, route, dest):
    for attempt in range(2):
        try:
            return stack.enter_context(provision(task, cell, solver, route, dest))
        except Exception as exc:
            log(args, "errors", phase="setup", attempt=attempt, cause=type(exc).__name__, **cell)
            if attempt:
                raise
            path = dest / "requests.jsonl"
            if path.exists():
                require(not path.stat().st_size, "request before barrier")
                path.rename(dest / "setup-requests.jsonl")


def preflight(args, solver, route, task):
    dest = args.out / "preflight"
    dest.mkdir()
    cell = dict(arm="stock", task_id="smoke", contract=args.contract)
    with provision(task, cell, solver, route, dest) as (cid, wd, py, gate, _, _):
        for tool, options in (("codex", ["--version"]), ("codex", ["--help"]),
                              ("rw", ["--help"]), ("rg", ["--version"])):
            p = run(*guest(cid, wd, "/opt/solver/" + tool, *options))
            output = p.stdout + p.stderr
            (dest / (tool + "-".join(options) + ".log")).write_bytes(output)
            if tool == "rw" and options == ["--help"]:
                require(b"--terminal-mode" in output, "rw missing terminal mode")
        if py:
            run(*guest(cid, "/tmp", py, "-I", "-c", """
import http.client
c = http.client.HTTPConnection('127.0.0.1', 18080, timeout=10)
c.request('POST', '/v1/responses', b'{"model":"invalid"}')
assert c.getresponse().status == 403
"""))
        else:
            run(*guest(cid, "/tmp", "/bin/sh", "-ec", """
url=http://127.0.0.1:18080/v1/responses
body='{"model":"invalid"}'
if command -v curl >/dev/null; then
    test "$(curl -s -o /dev/null -w '%{http_code}' -d "$body" "$url")" = 403
else
    wget -S -O /dev/null --post-data="$body" "$url" 2>&1 | grep -q ' 403'
fi
"""), timeout=15)
        summary = gate.get_cell_summary()
        require(summary["rejections"] == ["model"] and not summary["calls"]
                and not summary["infra_errors"], "broker rejection failed")
        save(dest / "broker.json", summary)


def measure(arm, summary, seconds, exit_code, *, timed_out=False, result=None):
    u = summary["usage"]
    inputs = u["uncached"] + u["cached"] + u["cache_write"]
    outputs = u["output"] + u["thinking"]
    total = inputs + outputs
    require(summary["usage_complete"] and not summary["infra_errors"], "incomplete broker usage")
    require(all(type(v) is int and v >= 0 for v in u.values())
            and inputs > 0 and total == u["total_tokens"] <= PROFILE.token_limit,
            "invalid or excessive tokens")
    calls = summary["calls"]
    tools = summary["tool_calls"]
    if arm == "rw-loop" and result:
        events = result.get("toolEvents", result.get("tool_events", []))
        n = result.get("toolCalls", result.get("tool_calls", 0))
        tools = max(tools, n if type(n) is int else 0, len(events) if isinstance(events, list) else 0)
    require(type(calls) is int and 1 <= calls <= CAPS[arm] and type(tools) is int and tools >= 0
            and (arm == "stock" or tools <= PROFILE.max_tool_calls), "generation or tool overrun")
    rejects = set(summary["rejections"])
    require(rejects <= {"call_limit", "tool_limit", "token_limit", "deadline"},
            "unexpected broker rejection")
    timeout = timed_out or seconds >= SECONDS or exit_code == 142 or "deadline" in rejects
    limit = (rejects or exit_code == 124 or total == PROFILE.token_limit
             or calls == CAPS[arm] or (arm == "rw-loop" and tools == PROFILE.max_tool_calls))
    require(exit_code == 0 or ((timeout or limit) and exit_code in (1, 2, 124, 137, 142, 143, None)),
            "abnormal solver exit")
    return dict(input_tokens=inputs, cached_input_tokens=u["cached"], output_tokens=outputs,
                nano_usd=sum(u[k] * rate for k, rate in PROFILE.rates.items()),
                generations=calls, tool_calls=tools, exit=exit_code,
                status="timeout" if timeout else "limit" if limit else "complete",
                elapsed_ms=1200000 if timeout else min(1200000, max(1, round(seconds * 1000))))


def audit_requests(path):
    for line in path.read_bytes().splitlines():
        row = json.loads(line)
        attempts = row["attempts"]
        require(len(attempts) <= 3, "too many retries")
        for a in attempts:
            require(a.get("response_effort") in (None, PROFILE.effort), "effort drift")
            require(not a.get("generated") or a.get("raw_usage"), "missing generated usage")
        for a in attempts[:-1]:
            require(not a["generated"] and a["retryable"]
                    and a["error"] in ("http_429", "http_429_sse", "transport", "truncated")
                    and a["retry_wait_seconds"] == 30, "invalid pre-generation retry")
        if attempts:
            require(not row.get("error") or row["error"] == "deadline", "failed upstream request")


def snapshot(task, cid, dest):
    disk_guard()
    mounts = json.loads(docker("inspect", "--format", "{{json .Mounts}}", cid))
    check_mounts(task, mounts)
    docker("stop", "-t", "5", cid)
    check_mounts(task, json.loads(docker("inspect", "--format", "{{json .Mounts}}", cid)))
    ref = docker("commit", cid)
    require(IMAGE.fullmatch(ref), "invalid snapshot ID")
    save(dest / "snapshot.json", dict(container_id=cid, snapshot=ref, committed_at=broker.now(),
                                      parent_image_id=task["environment"]["id"]))
    return ref


def progress(cell, state):
    print(f"Wave {cell['wave'] + 1}/4: slot {cell['slot']} ({cell['arm']}) {state}", flush=True)


def execute(cid, wd, py, cmd, instruction, deadline, dest):
    remaining = deadline - time.monotonic()
    require(remaining > 0, "missed dispatch")
    watchdog = [py, "-I", "-c", WATCHDOG] if py else [HELPER, "watchdog"]
    argv = guest(cid, wd, *watchdog, str(time.time() + remaining), *cmd)
    # A killed docker exec client alone leaves its guest process alive. The
    # guest watchdog independently enforces the same absolute wall deadline.
    with (dest / "stdout.log").open("wb") as out, (dest / "stderr.log").open("wb") as err:
        try:
            return subprocess.run(argv, input=instruction, timeout=remaining,
                                  stdout=out, stderr=err).returncode
        except subprocess.TimeoutExpired:
            return None


def solve(args, task, cell, solver, route, barrier, release):
    cell = dict(cell, contract=args.contract)
    dest = args.out / "results" / str(cell["slot"])
    dest.mkdir(parents=True)
    with contextlib.ExitStack() as stack:
        instruction = (args.cache / task["name"] / "instruction.md").read_bytes()
        require(broker.digest(instruction) == task["instruction_sha256"], "instruction changed")
        cid, wd, py, gate, links, processes = setup(args, stack, task, cell, solver, route, dest)
        cell["transport_mode"] = transport_mode(py)
        cmd = command(cell["arm"], args.budget, wd)
        save(dest / "command.json", cmd)
        require(all(p.poll() is None for p in processes) and not gate.requests_path.stat().st_size,
                "invalid broker before release")
        barrier.wait()
        t0 = release["t0"]
        gate.deadline = t0 + SECONDS
        log(args, "events", phase="started", **cell, **release)
        progress(cell, "started")
        try:
            code = execute(cid, wd, py, cmd, instruction, gate.deadline, dest)
        finally:
            gate.stopping.set()
            alive = all(p.poll() is None for p in processes)
            links.close()
        t1 = time.monotonic()
        finished = broker.now()
        log(args, "events", phase="finished", **cell, **release, finished_at=finished, t1=t1, exit=code)
        raw = b""
        if cell["arm"] == "rw-loop":
            raw = run(*guest(cid, "/tmp", "cat", RESULT), timeout=10, check=False).stdout
            if raw:
                (dest / "rw_result.json").write_bytes(raw)
        ref = snapshot(task, cid, dest)
    summary = gate.get_cell_summary()
    save(dest / "broker.json", summary)
    require(alive, "bridge terminated early")
    audit_requests(gate.requests_path)
    metrics = measure(cell["arm"], summary, t1-t0, code, timed_out=code is None,
                      result=json.loads(raw) if raw else None)
    row = {**ROUTE, **cell, **release, **metrics, "snapshot": ref, "finished_at": finished, "t1": t1}
    save(dest / "solve.json", row)
    progress(cell, "finished")
    return row


def grade(args, task, row):
    receipts = []
    for i in range(2):
        dest = args.out / "grades" / str(row["slot"]) / str(i)
        kit(args, "grade.py", row["task_id"], row["snapshot"], dest, "--cache", args.cache)
        r = read(dest / "receipt.json")
        reward = r["reward"]
        require(type(reward) is int and reward in (0, 1)
                and read(dest / "reward.json") == {"reward": reward}
                and r["snapshot"] == row["snapshot"] and r["network"] == "none"
                and r["tests_sha256"] == task["tests_sha256"]
                and r["verifier"] == task["verifier"]["id"]
                and r["log_sha256"] == sha(dest / "verifier.log")
                and type(r["exit"]) is int and (r["exit"] == 0 or (r["exit"] == 1 and not reward))
                and type(r["elapsed_ms"]) is int
                and 0 <= r["elapsed_ms"] <= 1000 * min(1800, task.get("verifier_limit_s", 600)),
                "invalid verifier receipt")
        receipts.append(r)
    # Independent verifier durations vary. Both must be within the sealed limit.
    require(all(receipts[0][k] == receipts[1][k] for k in
                ("reward", "snapshot", "tests_sha256", "verifier", "exit")), "replay mismatch")
    row["reward"] = receipts[0]["reward"]
    save(args.out / "results" / str(row["slot"]) / "cell.json", row)
    return row


def disk_guard():
    require(shutil.disk_usage("/tmp").free >= 12 * 2**30, "low disk space")


def wave(args, tasks, cells, solver, digest):
    index = cells[0]["wave"]
    base = args.out / "waves"
    keys = list(dict.fromkeys(c["task_id"] for c in cells))
    # Contract compliance: load the smaller image pair first to minimize peak disk usage.
    keys.sort(key=lambda k: (
        tasks[k].get("environment", {}).get("compressed_bytes", 0)
        + tasks[k].get("verifier", {}).get("compressed_bytes", 0)
    ))
    for key in keys:
        disk_guard()
        preload(args, key)
        preload(args, key, "--offline")
    route, digest = verify_route(base / f"wave_{index}_pre_route.json", digest)
    if args.preflight_only:
        preflight(args, solver, route, tasks["smoke"])
        rows = []
    else:
        release = dict(concurrency=len(cells))

        def disclose():
            disk_guard()
            release.update(t0=time.monotonic(), disclosed_at=broker.now())

        barrier = threading.Barrier(len(cells), action=disclose)

        def worker(cell):
            try:
                return solve(args, tasks[cell["task_id"]], cell, solver, route, barrier, release)
            except BaseException as exc:
                if "t0" not in release:
                    barrier.abort()
                log(args, "errors", **cell, phase="solve", cause=type(exc).__name__)
                raise

        with ThreadPoolExecutor(max_workers=len(cells)) as pool:
            # Submit every cell before waiting. Never cancel or replace a disclosed attempt.
            futures = [pool.submit(worker, cell) for cell in cells]
        verify_route(base / f"wave_{index}_post_route.json", digest)
        rows = [f.result() for f in futures]
    # Retain unverified snapshots for diagnosis. Once both receipts are saved,
    # clean up even if a later grade or another cleanup operation fails.
    with contextlib.ExitStack() as images:
        if not args.keep_images:
            for key in keys:
                images.callback(preload, args, key, "--release")
        for row in rows:
            disk_guard()
            grade(args, tasks[row["task_id"]], row)
            if not args.keep_images:
                images.callback(docker, "image", "rm", row["snapshot"])
    return rows, digest


def aggregate(args, rows):
    costs = {}
    for arm in CAPS:
        items = [r for r in rows if r["arm"] == arm]
        costs[arm] = dict(nano_usd=sum(r["nano_usd"] for r in items),
                          tokens=sum(r["input_tokens"] + r["output_tokens"] for r in items))
    save(args.out / "costs.json", costs)
    save(args.out / "cells.json", rows)
    if args.smoke:
        save(args.out / "summary.json", dict(smoke=True, cells=rows, costs=costs))
        for r in rows:
            print(json.dumps({**r, "errors": read(args.out / "results" / str(r["slot"])
                                                  / "broker.json")["infra_errors"]}))
    else:
        raw = kit(args, "score.py", args.out / "cells.json", "--receipts", args.out / "grades")
        summary = json.loads(raw)
        require(summary["receipts_verified"] is True and all(
            costs[arm][k] == summary[arm.replace("-", "_")][k] for arm in CAPS for k in costs[arm]),
            "unverified score or inconsistent accounting")
        (args.out / "summary.json").write_bytes(raw)


def evidence(args):
    with (args.out / "requests.jsonl").open("wb") as f:
        for slot in range(16):
            p = args.out / "results" / str(slot) / "requests.jsonl"
            if p.exists():
                for line in p.read_bytes().splitlines():
                    r = json.loads(line)
                    f.write(json.dumps(dict(r, slot=slot)).encode() + b"\n")
                    for attempt in r["attempts"]:
                        if attempt.get("error"):
                            log(args, "errors", phase="request", slot=slot, **attempt)
    checksums(args.out)


def checksums(out):
    with (out / "SHA256SUMS").open("w") as f:
        for p in sorted(out.rglob("*")):
            if p.is_file() and p.name != "SHA256SUMS":
                print(sha(p), " " + p.relative_to(out).as_posix(), file=f)


def supervise(args):
    args.out.mkdir(mode=0o700, parents=True, exist_ok=False)
    if args.freeze:
        freeze_bundle(args, verify_freeze(args))
        checksums(args.out)
        return
    for stream in ("events", "errors"):
        (args.out / (stream + ".jsonl")).touch()
    try:
        freeze = verify_freeze(args)
        args.contract = freeze["route"]["contract"]
        save(args.out / "implementation-freeze.json", freeze)
        tasks, order = schedule(args)
        save(args.out / "manifest.json", dict(route=freeze["route"], order=order, budget=args.budget,
             guest_helper_sha256=freeze["guest_helper_sha256"],
             concurrency=2 if args.smoke else 4, smoke=args.smoke, preflight_only=args.preflight_only,
             freeze_sha256=sha(args.out / "implementation-freeze.json"),
             rates=dict(PROFILE.rates), caps=CAPS, max_tool_calls=PROFILE.max_tool_calls,
             token_limit=PROFILE.token_limit, wall_seconds=SECONDS, command_seconds=600))
        rows = []
        digest = None
        try:
            with tempfile.TemporaryDirectory(prefix="tb-bin-", dir="/tmp") as tmp:
                solver = Path(tmp) / "solver"
                solver.mkdir()
                solver.chmod(0o755)
                staged = {solver / name: source for name, source in sources(args).items()}
                staged[solver.parent / HELPER_NAME] = args.guest_helper
                for target, source in staged.items():
                    shutil.copyfile(source, target)
                    if target.name == "codex":
                        expected = freeze["stock_sha256"]
                    elif target.name == "codex-code-mode-host" and "stock_host_sha256" in freeze:
                        expected = freeze["stock_host_sha256"]
                    else:
                        expected = freeze["files"][str(source.resolve())]
                    require(sha(target) == expected, "staging mismatch")
                    target.chmod(0o555)
                for i in range(0, len(order), 4):
                    batch, digest = wave(args, tasks, order[i:i+4], solver, digest)
                    rows.extend(batch)
        finally:
            require(verify_freeze(args) == freeze, "implementation changed during run")
        if not args.preflight_only:
            aggregate(args, rows)
        log(args, "events", phase="verified", route_digest=digest)
    except Exception as exc:
        log(args, "errors", phase="supervisor", cause=type(exc).__name__, detail=str(exc)[:1024])
        raise
    finally:
        evidence(args)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--lock", type=Path, default=Path("active"))
    parser.add_argument("--public", "--kit", type=Path, default=PUBLIC)
    parser.add_argument("--cache", type=Path, default=Path("cache"))
    parser.add_argument("--proxy")
    parser.add_argument("--keep-images", action="store_true")
    parser.add_argument("--codex-bin", "--stock", type=Path, default=BIN / "codex")
    parser.add_argument("--codex-host-bin", type=Path)
    parser.add_argument("--rw-bin", type=Path, default=BIN / "rw")
    parser.add_argument("--guest-helper", type=Path, help="defaults to rw-guest-helper beside --rw-bin")
    parser.add_argument("--rg-bin", type=Path, default=BIN / "rg")
    parser.add_argument("--budget", type=int, default=4800)
    parser.add_argument("--concurrency", type=int, choices=[4], default=4)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--freeze", action="store_true",
                      help="stage an implementation bundle in --out without activating the kit")
    mode.add_argument("--smoke", action="store_true")
    mode.add_argument("--preflight-only", action="store_true")
    args = parser.parse_args(argv)
    if args.guest_helper is None:
        args.guest_helper = args.rw_bin.with_name(HELPER_NAME)
    if args.codex_host_bin is None:
        args.codex_host_bin = args.codex_bin.with_name("codex-code-mode-host")
    return args


if __name__ == "__main__":
    os.umask(0o077)
    options = parse_args()
    try:
        supervise(options)
    except Exception as error:
        if options.freeze or options.smoke or options.preflight_only:
            raise
        sys.exit(f"Run invalid ({type(error).__name__}). See errors.jsonl.")
