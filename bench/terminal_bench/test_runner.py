"""Offline challenge tests. No Docker daemon, model endpoint or activated data."""

import contextlib
import io
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import tomllib
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

if __package__:
    from . import runner as r
else:
    import runner as r

broker = r.broker
IMAGE = "sha256:" + "a" * 64
SNAP = "sha256:" + "b" * 64
TASK = dict(cpus=2, memory_mb=4096, environment=dict(id=IMAGE), verifier=dict(id=IMAGE),
            artifacts=["/app/output"], tests_sha256="c" * 64, verifier_limit_s=25)
META = dict(id=r.MODEL, owned_by="openai", created=1797033600)
V6_PUBLIC = Path("/tmp/rw-challenger-v6/public")
HELPER_BIN = next(
    (p for p in (
        Path("/tmp/rw-v8-solver-bin/rw-guest-helper"),
        Path("/tmp/rw-v7-solver-bin/rw-guest-helper"),
        Path("/tmp/rw-v6-solver-bin/rw-guest-helper"),
        Path("/tmp/rw-v5-transport-addendum/bin/rw-guest-helper"),
    ) if p.is_file()),
    Path("/tmp/rw-v7-solver-bin/rw-guest-helper"),
)


def summary(factor=1):
    usage = dict(uncached=70*factor, cache_write=10*factor, cached=20*factor,
                 output=15*factor, thinking=5*factor, total_tokens=120*factor)
    return dict(usage=usage, usage_complete=True, infra_errors=[], calls=2, tool_calls=3,
                rejections=[])


class Offline(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.route = broker.Route("cliproxyapi", r.ROUTE["endpoint_id"],
                                  {"Authorization": "Bearer private-key"})

    def mock(self, obj, name, *args, **kw):
        return self.stack.enter_context(patch.object(obj, name, *args, **kw))

    def test_profile_and_local_broker_policy(self):
        p = r.PROFILE
        self.assertEqual((p.model, p.effort, p.provider, p.stock_client, p.max_calls,
                          p.max_tool_calls, p.token_limit),
                         ("gpt-6.3-astra", "medium", "cliproxyapi", "codex", 24, 48, 1500000))
        self.assertEqual(dict(p.rates), dict(uncached=8000, cached=400, cache_write=8000,
                                             output=40000, thinking=40000))
        body = dict(model=r.MODEL, reasoning=dict(effort="medium"), input="synthetic")
        for arm in ("stock", "rw-loop"):
            gate = broker.Broker(self.root / "sock", arm, self.root / "log", profile=p,
                                 route=self.route, version=r.VERSION, max_calls=r.CAPS[arm])
            self.assertEqual(gate.max_calls, 100 if arm == "stock" else 24)
            self.assertEqual(gate.check(dict(body, model="wrong")), "model")
            self.assertEqual(gate.check(dict(body, tools=[dict(type="web_search")])), "tools")
            names = ["exec_command"] if arm == "stock" else ["inspect", "edit", "verify"]
            self.assertIsNone(gate.check(dict(body, tools=[dict(type="function", name=n)
                                                          for n in names])))

    def test_codex(self):
        config = tomllib.loads(r.CONFIG)
        self.assertEqual(config["model"], r.MODEL)
        self.assertEqual(config["model_reasoning_effort"], "medium")
        self.assertEqual(config["web_search"], "disabled")
        self.assertFalse(config["features"]["multi_agent_v2"])
        self.assertFalse(config["agents"]["enabled"])
        self.assertEqual(config["model_providers"][config["model_provider"]],
                         dict(name="CLIPROXYAPI", base_url="http://127.0.0.1:18080/v1",
                              wire_api="responses", experimental_bearer_token="broker-managed",
                              supports_websockets=False, request_max_retries=0,
                              stream_max_retries=0, stream_idle_timeout_ms=1200000))
        self.assertEqual(r.command("stock", 12, "/task here"), [
            "/opt/solver/codex", "exec", "--skip-git-repo-check", "--ephemeral", "--json",
            "--color", "never", "-m", r.MODEL, "-c", 'model_reasoning_effort="medium"',
            "-c", 'web_search="disabled"', "-c", 'approval_policy="never"',
            "-c", 'sandbox_mode="danger-full-access"', "-C", "/task here", "-"])

    def test_rw(self):
        self.assertEqual(r.command("rw-loop", 12345, "/task"), [
            "/opt/solver/rw", "run", "--prompt-file", "-", "--repo", "/task", "--mode", "auto",
            "--budget", "12345", "--hybrid", "--terminal-mode", "--max-turns", "24",
            "--max-tool-calls", "48", "--keep-failed", "--responses-url",
            "http://127.0.0.1:18080/v1/responses", "--model", r.MODEL,
            "--reasoning-effort", "medium", "--result-json", "/tmp/rw_sol_tmp/rw_result.json"])

    def test_guest_environment_and_flags(self):
        argv = r.guest("container", "/work", "true")
        shell = argv[argv.index("-c")+1]
        self.assertNotIn("env -i", shell)
        self.assertIn('PATH="/opt/solver:$PATH"', shell)
        self.assertLess(shell.rindex("-u "), shell.index("PATH="))
        for name in ["http_proxy", "HTTPS_PROXY", "OPENAI_API_KEY"]:
            self.assertIn("-u " + name, shell)
        self.assertIn("HOME=/tmp/rw_sol_home", argv)
        self.assertIn("TMPDIR=/tmp/rw_sol_tmp", argv)
        self.assertEqual(r.flags(TASK), ["--pull=never", "--platform=linux/amd64",
            "--network=none", "--cpus=2", "--memory=4096m", "--memory-swap=4096m",
            "--pids-limit=512"])
        for token in ("/tests", "/sys/class/net/lo", "/var/run/docker.sock", "python3"):
            self.assertIn(token, r.SETUP)
        self.assertIn("codex-code-mode-host", r.WATCHDOG)
        compile(r.WATCHDOG, "<watchdog>", "exec")

    def test_artifacts(self):
        for path in ("/opt/solver", "/opt/solver/x", "/tmp/rw_sol_home/input", r.HELPER,
                     "/tmp/rw_sol_tmp", "/run/broker/broker.sock", "/app/../etc", "/", "rel",
                     "//opt/solver/x", "/opt//solver/y", "/app/data", "/app/data/dir", "/app"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                r.check_mounts(dict(artifacts=[path]), [{"Destination": "/app/data"}])
        r.check_mounts(TASK, [{"Destination": "/app/out"}])

    def test_no_snapshot_on_mount(self):
        self.mock(r, "disk_guard")
        docker = self.mock(r, "docker", return_value='[{"Destination":"/app"}]')
        with self.assertRaises(ValueError):
            r.snapshot(TASK, "id", self.root)
        self.assertEqual(docker.call_count, 1)

    def catalog(self, meta=META, digest="stable", version=r.VERSION):
        load = self.mock(broker, "load_route", return_value=self.route)
        response = io.BytesIO(json.dumps(meta).encode())
        client = self.mock(r.urllib.request, "build_opener").return_value
        client.open.return_value = response
        proxy = self.mock(r.urllib.request, "ProxyHandler")
        self.mock(broker, "attest_route_evidence", return_value=(version, META, {}, digest))
        return load, client, proxy

    def test_route(self):
        load, client, proxy = self.catalog()
        path = self.root / "route.json"
        with patch.dict(os.environ, HTTP_PROXY="http://invalid", HTTPS_PROXY="http://invalid"):
            self.assertEqual(r.verify_route(path), (self.route, "stable"))
        proxy.assert_called_once_with({})
        load.assert_called_once_with(provider="cliproxyapi")
        req = client.open.call_args.args[0]
        self.assertEqual(req.full_url, "http://127.0.0.1:8317/v1/models/gpt-6.3-astra")
        self.assertEqual(req.get_method(), "GET")
        self.assertEqual(req.get_header("Authorization"), "Bearer private-key")
        self.assertNotIn("private-key", path.read_text())
        self.assertEqual(r.read(path)["version"], "gpt-6.3-astra@created=1797033600")

    def test_route_drift(self):
        path = self.root / "route.json"
        for overrides in (dict(meta=dict(META, created=0)), dict(meta=dict(META, owned_by="other")),
                          dict(meta=dict(META, id="wrong")), dict(digest="drift"), dict(version="old")):
            self.catalog(**overrides)
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                r.verify_route(path, "stable")
            self.assertFalse(r.read(path)["verified"])

    def test_usage(self):
        row = r.measure("rw-loop", summary(), 0, 0, result={"toolEvents": [{}]*4})
        self.assertEqual(row, dict(input_tokens=100, cached_input_tokens=20, output_tokens=20,
                         nano_usd=1448000, generations=2, tool_calls=4, status="complete",
                         elapsed_ms=1, exit=0))
        self.assertEqual(r.measure("stock", summary(), 2.9997, 0)["elapsed_ms"], 3000)

    def test_clean_stops(self):
        for s, code in [(dict(summary(), rejections=["token_limit"]), 1),
                        (summary(12500), 0), (dict(summary(), calls=24), 0),
                        (dict(summary(), tool_calls=48), 0), (summary(), 124)]:
            row = r.measure("rw-loop", s, 28, code)
            self.assertEqual((row["status"], row["elapsed_ms"]), ("limit", 28000))
        for seconds, code, flag in [(1200.2, 0, False), (1199.4, None, True), (1199, 142, False)]:
            row = r.measure("stock", summary(), seconds, code, timed_out=flag)
            self.assertEqual((row["status"], row["elapsed_ms"]), ("timeout", 1200000))

    def test_invalid_usage(self):
        for s in (summary(12501), dict(summary(), infra_errors=["broken"]),
                  dict(summary(), usage_complete=False), dict(summary(), rejections=["tools"]),
                  dict(summary(), calls=25), dict(summary(), calls=0), dict(summary(), tool_calls=49)):
            with self.subTest(s=s), self.assertRaises(ValueError):
                r.measure("rw-loop", s, 0.4, 0)
        with self.assertRaises(ValueError):
            r.measure("stock", summary(), 3, 127)

    def test_retry_and_effort_audit(self):
        p = self.root / "attempts"
        failed = dict(error="transport", generated=False, retryable=True, retry_wait_seconds=30)
        final = dict(generated=True, raw_usage={"input_tokens": 7}, response_effort="medium")

        def audit(*attempts):
            p.write_text(json.dumps(dict(attempts=attempts)) + "\n")
            r.audit_requests(p)

        audit(failed, failed, final)
        for attempts in ((failed, failed, failed, final), (dict(failed, retry_wait_seconds=2), final),
                         (dict(failed, error="http_500"), final), (dict(failed, generated=True), final),
                         (dict(final, response_effort="high"),), (dict(final, raw_usage=None),)):
            with self.subTest(attempts=attempts), self.assertRaises(ValueError):
                audit(*attempts)

    @unittest.skipUnless(HELPER_BIN.is_file(), "external guest helper unavailable")
    def test_guest_helper_elf(self):
        data = HELPER_BIN.read_bytes()
        self.assertEqual(data[:7], b"\x7fELF\x02\x01\x01")
        self.assertEqual(struct.unpack_from("<HH", data, 16), (3, 62))  # ET_DYN, EM_X86_64
        offset, = struct.unpack_from("<Q", data, 32)
        size, count = struct.unpack_from("<HH", data, 54)
        self.assertEqual(size, 56)
        segments, tags = [], []
        for i in range(count):
            kind, _, start, _, _, length, _, _ = struct.unpack_from("<II6Q", data, offset+i*size)
            segments.append(kind)
            if kind == 2:  # PT_DYNAMIC
                for j in range(start, start+length, 16):
                    tag, value = struct.unpack_from("<QQ", data, j)
                    if not tag:
                        break
                    tags.append((tag, value))
        self.assertIn(1, segments)
        self.assertNotIn(3, segments)  # PT_INTERP
        self.assertFalse(any(tag == 1 for tag, _ in tags))  # DT_NEEDED
        self.assertTrue(any(tag == 0x6ffffffb and value & 0x8000000 for tag, value in tags))

    def test_contract_fallback(self):
        self.assertEqual(r.contract_version(self.root, {}), "5.0")
        (self.root / "score.py").write_text('ROUTE = {"contract": "6.1", "model": MODEL}')
        self.assertEqual(r.contract_version(self.root, {}), "6.1")
        self.assertEqual(r.contract_version(self.root, {"contract": "6.2"}), "6.2")

    def test_helper_cli(self):
        options = ["--out", "out", "--rw-bin", "/bin/rw", "--smoke"]
        self.assertEqual(r.parse_args(options).guest_helper, Path("/bin/rw-guest-helper"))
        self.assertEqual(r.parse_args(options + ["--guest-helper", str(HELPER_BIN)]).guest_helper,
                         HELPER_BIN)

    def test_runtime_probe(self):
        helper = self.root / r.HELPER_NAME
        helper.touch(mode=0o755)
        probe = r.PROBE.replace(r.HELPER, str(helper))
        def detect():
            return subprocess.check_output(["/bin/sh", "-c", probe],
                                           env={"PATH": str(self.root)}, text=True).strip()
        self.assertEqual(detect(), "static-musl-helper")
        python = self.root / "python3"
        python.symlink_to("/usr/bin/false")
        self.assertEqual(detect(), "static-musl-helper")
        python.unlink()
        python.symlink_to(sys.executable)
        self.assertEqual(detect(), str(python))

    def test_provision_platforms(self):
        for platform in ("darwin", "linux"):
            for arm in r.CAPS:
                for py in ("/usr/bin/python3", None):
                    with self.subTest(platform=platform, arm=arm, py=py):
                        self.check_provision(platform, arm, py)

    def check_provision(self, platform, arm, py):
        cid = "f" * 64
        dest = self.root
        solver = self.root / "solver"
        probe = (py or "static-musl-helper") + "\n"
        with contextlib.ExitStack() as stack:
            commands = []
            def docker(*cmd, **kwargs):
                commands.append(cmd)
                if cmd[0] == "run":
                    return cid
                if cmd[0] == "inspect":
                    if cmd[2] == "{{.Image}}":
                        return IMAGE
                    return json.dumps([dict(Destination=r.HELPER, RW=False)])
                return "/native" if platform == "linux" else ""

            stack.enter_context(patch.object(r.sys, "platform", platform))
            stack.enter_context(patch.object(r, "docker", docker))
            stack.enter_context(patch.object(r, "run",
                return_value=subprocess.CompletedProcess([], 0, probe.encode(), b"")))
            bridge = stack.enter_context(patch.object(r.subprocess, "Popen"))
            bridge.return_value.stderr.readline.return_value = b"READY\n"
            stack.enter_context(patch.object(r.selectors, "DefaultSelector"))
            stack.enter_context(patch.object(r.uds_bridge, "relay_host"))
            gate = stack.enter_context(patch.object(r, "ChallengeBroker"))
            stack.enter_context(patch.object(Path, "chmod"))
            with r.provision(TASK, dict(arm=arm, task_id="test", contract="6.0"), solver,
                             self.route, dest) as ready:
                self.assertEqual(ready[2], py)
                self.assertEqual(ready[1], "/app" if platform == "darwin" else "/native")
                self.assertEqual(gate.call_args.kwargs["contract"], "6.0")
                self.assertEqual(gate.call_args.kwargs["max_calls"], r.CAPS[arm])
                self.assertIs(gate.call_args.kwargs["profile"], r.PROFILE)
            launch = next(cmd for cmd in commands if cmd[0] == "run")
            self.assertEqual(launch[-5:], ("--entrypoint", "/bin/sh", IMAGE, "-c", "sleep 3600"))
            self.assertIn(str(solver) + ":/opt/solver:ro", launch)
            self.assertIn(f"{self.root / r.HELPER_NAME}:{r.HELPER}:ro", launch)
            self.assertNotIn("--user", launch)
            self.assertNotIn("--cap-drop=ALL", launch)
            self.assertEqual(launch.count("-v"), 2 if platform == "darwin" else 3)
            self.assertEqual(bridge.call_count, 2 if platform == "darwin" else 1)
            for call in bridge.call_args_list:
                argv = call.args[0]
                self.assertNotIn("rw-transport", argv[argv.index("-c")+1])
                start = [py, "-I", "-u", "/opt/solver/uds_bridge.py"] if py else [r.HELPER, "bridge"]
                end = argv.index("--socket")
                self.assertEqual(argv[end-len(start):end], start)
            if platform == "darwin":
                self.assertEqual(bridge.call_args_list[0].args[0][-1], "--relay")
                self.assertEqual(bridge.call_args.args[0][-1], "/tmp/rw_sol_broker/broker.sock")
            else:
                self.assertTrue(any(":/run/broker/broker.sock:ro" in arg for arg in launch))
            self.assertEqual(commands[-1], ("rm", "-fv", cid))

    def test_solver_stdin_deadline(self):
        proc = self.mock(subprocess, "run", return_value=SimpleNamespace(returncode=0))
        self.mock(r.time, "monotonic", return_value=25.0)
        cmd = r.command("stock", 200, "/work")
        rc = r.execute("id", "/work", "/usr/bin/python3", cmd, b"exact\n", 60, self.root)
        self.assertEqual(rc, 0)
        self.assertEqual(proc.call_args.kwargs["input"], b"exact\n")
        self.assertEqual(proc.call_args.kwargs["timeout"], 35)
        argv = proc.call_args.args[0]
        self.assertEqual(argv[-len(cmd):], cmd)
        self.assertIn(r.WATCHDOG, argv)
        proc.side_effect = subprocess.TimeoutExpired("exec", 35)
        self.assertIsNone(r.execute("id", "/work", None, cmd, b"exact", 60, self.root))
        argv = proc.call_args.args[0]
        self.assertEqual(argv[-len(cmd)-3:-len(cmd)-1], [r.HELPER, "watchdog"])

    def test_flat_import(self):
        runner = self.root / "runner"
        runner.mkdir()
        for f in (r.__file__, broker.__file__, r.uds_bridge.__file__):
            shutil.copyfile(f, runner / Path(f).name)
        subprocess.run([sys.executable, "-B", "-c",
                        "import runner; assert runner.LIB == runner.HERE; "
                        "assert runner.PROFILE.stock_client == 'codex'"], cwd=runner, check=True)
        self.assertFalse((runner / "__pycache__").exists())


class Matrix(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.out = self.root / "out"
        self.public = self.root / "public"
        self.public.mkdir()
        self.lock = self.root / "active"
        self.cache = self.root / "cache"
        self.lock.mkdir()
        self.args = r.parse_args(["--out", str(self.out), "--public", str(self.public),
                                  "--cache", str(self.cache), "--lock", str(self.lock),
                                  "--proxy", "http://127.0.0.1:1080",
                                  "--guest-helper", str(self.root / r.HELPER_NAME)])
        for tool, attr in (("rw", "rw_bin"), ("codex", "codex_bin"), ("rg", "rg_bin"),
                           ("codex-code-mode-host", "codex_host_bin"), (r.HELPER_NAME, "guest_helper")):
            p = self.root / tool
            p.write_text(tool)
            setattr(self.args, attr, p)
        shutil.copytree(r.HERE / "helper", self.root / "helper")
        self.stack.enter_context(patch.object(r, "HERE", self.root))
        self.make_kit("5.0", r.PUBLIC)
        self.py = "/usr/bin/python3"
        self.trace = []
        self.attempts = {}
        self.setup_failures = 0
        self.bad_grade = None
        self.capture = self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.original_run = r.run
        self.original_measure = r.measure
        self.stack.enter_context(patch.object(r.shutil, "disk_usage", return_value=SimpleNamespace(free=2**35)))
        self.stack.enter_context(patch.object(r, "run", self.run_mock))
        self.stack.enter_context(patch.object(r, "provision", self.provision))
        self.stack.enter_context(patch.object(r, "execute", self.execute))
        self.stack.enter_context(patch.object(r, "verify_route", self.route))
        self.stack.enter_context(patch.object(r, "measure", self.measure))

    def make_kit(self, version, kit):
        # Run the public scorer unchanged with synthetic data and commitment hashes.
        scorer = kit / "score.py"
        if scorer.is_file():
            shutil.copyfile(scorer, self.public / "score.py")
        else:
            (self.public / "score.py").write_text('raise SystemExit("external scorer unavailable")\n')
        route = dict(r.ROUTE, contract=version)
        ids = sorted([f"synthetic-{i}" for i in range(8)],
                     key=lambda k: broker.digest((f"rw-v{version}-order:" + k).encode()))
        tasks = {}
        for key in ids + ["smoke"]:
            p = self.cache / key / "instruction.md"
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(key.encode() + b"\n")
            tasks[key] = dict(TASK, name=key, instruction_sha256=r.sha(p))
        r.save(self.public / "smoke.json", tasks.pop("smoke"))
        r.save(self.lock / "lock.json", dict(tasks=tasks))
        (self.lock / "ids.txt").write_text("\n".join(ids) + "\n")
        self.order = [dict(slot=i, wave=i//4, arm=["stock", "rw-loop", "rw-loop", "stock"][i%4],
                           task_id=ids[i//2]) for i in range(16)]
        r.save(self.lock / "order.json", self.order)
        c = dict(route, stock_sha256=r.sha(self.args.codex_bin),
                 ids_sha256=r.sha(self.lock / "ids.txt"), lock_sha256=r.sha(self.lock / "lock.json"),
                 smoke_sha256=r.sha(self.public / "smoke.json"))
        (self.public / "SHA256SUMS").write_text("fixture")
        files = {str(Path(p).resolve()): r.sha(Path(p))
                 for p in r.implementation(self.args).values()}
        freeze = self.lock / "implementation-freeze.json"
        doc = dict(route=route, stock_sha256=c["stock_sha256"], files=files,
                   manifest_sha256=r.sha(self.public / "SHA256SUMS"))
        if version == "6.0":
            c["order_sha256"] = r.sha(self.lock / "order.json")
            c["stock_host_sha256"] = doc["stock_host_sha256"] = r.sha(self.args.codex_host_bin)
            doc["implementation_sha256"] = broker.digest(
                json.dumps(files, sort_keys=True, separators=(",", ":")).encode())
        r.save(self.public / "commitment.json", c)
        r.save(freeze, doc)
        r.save(self.lock / "activation.json",
               dict(sha256={freeze.name: r.sha(freeze)},
                    commitment_sha256=r.sha(self.public / "commitment.json")))

    def route(self, path, expected):
        self.trace.append(path.stem)
        self.assertEqual(expected, None if path.stem == "wave_0_pre_route" else "stable")
        r.save(path, dict(route_digest="stable"))
        return "route", "stable"

    @contextlib.contextmanager
    def provision(self, task, cell, solver, route, dest):
        i = cell["slot"]
        self.attempts[i] = self.attempts.get(i, 0) + 1
        if i == 1 and self.attempts[i] <= self.setup_failures:
            raise OSError("synthetic setup failure")
        self.assertEqual({p.name for p in solver.iterdir()},
                         {"codex", "codex-code-mode-host", "rw", "rg", "uds_bridge.py"})
        self.assertTrue(all(p.stat().st_mode & 0o777 == 0o555 for p in solver.iterdir()))
        helper = solver.parent / r.HELPER_NAME
        self.assertEqual(r.sha(helper), r.sha(self.args.guest_helper))
        self.assertEqual(helper.stat().st_mode & 0o777, 0o555)
        p = dest / "requests.jsonl"
        p.touch()
        gate = r.ChallengeBroker(self.root / "sock", cell["arm"], p, contract=cell["contract"],
                                 route=broker.Route(r.PROFILE.provider, r.ROUTE["endpoint_id"], {}),
                                 version=r.VERSION, profile=r.PROFILE)
        gate._summary = lambda: summary(2 if cell["arm"] == "stock" else 1)
        with contextlib.ExitStack() as links:
            links.callback(self.trace.append, ("closed", i))
            self.trace.append(("ready", i))
            yield str(i), "/real/task", self.py, gate, links, []
        self.trace.append(("removed", i))

    def execute(self, cid, wd, py, cmd, instruction, deadline, dest):
        i = int(cid)
        key = "smoke" if self.args.smoke else self.order[i]["task_id"]
        self.assertEqual(instruction, key.encode() + b"\n")
        self.assertIn("/real/task", cmd)
        self.trace.append(("execute", i))
        (dest / "requests.jsonl").write_text('{"attempts":[]}\n')
        return 0

    def measure(self, arm, summary, seconds, code, **kw):
        return self.original_measure(arm, summary, 8 if arm == "stock" else 4, code, **kw)

    def run_mock(self, *cmd, **kw):
        output = b""
        if cmd[0] == "docker":
            if cmd[1] == "inspect":
                output = b"[]"
            elif cmd[1] == "exec":
                self.assertEqual(cmd[-1], r.RESULT)
                output = b'{"toolCalls":3}'
            elif cmd[1] == "commit":
                i = int(cmd[-1])
                self.trace.append(("commit", i))
                output = f"sha256:{i:064x}".encode()
            elif cmd[1] == "stop":
                self.trace.append(("stop", int(cmd[-1])))
            elif cmd[1:3] == ("image", "rm"):
                self.trace.append(("rm", int(cmd[-1][7:], 16)))
            else:
                self.fail_unexpected(cmd)
        elif cmd[2] == self.public / "preload.py":
            self.assertEqual(kw["env"]["HTTPS_PROXY"], self.args.proxy)
            self.trace.append((cmd[-3] if str(cmd[-3]).startswith("--") else "load", cmd[3]))
        elif cmd[2] == self.public / "grade.py":
            _, _, _, key, ref, dest, *_ = cmd
            i, n = int(dest.parent.name), int(dest.name)
            self.trace.append(("grade", i, n))
            self.assertEqual(ref, f"sha256:{i:064x}")
            dest.mkdir(parents=True)
            reward = int(i//2 < 5 or (i//2 == 5 and self.order[i]["arm"] == "rw-loop"))
            (dest / "verifier.log").write_text(f"synthetic log {i} {n}")
            rec = dict(snapshot=ref, tests_sha256=TASK["tests_sha256"], verifier=IMAGE,
                       network="none", reward=reward, exit=0, elapsed_ms=25+n,
                       log_sha256=r.sha(dest / "verifier.log"))
            if n == 1 and self.bad_grade:
                rec.update(self.bad_grade)
            r.save(dest / "receipt.json", rec)
            r.save(dest / "reward.json", dict(reward=rec["reward"]))
        elif cmd[2] == self.public / "score.py":
            self.assertIn("--receipts", cmd)
            return self.original_run(*cmd, **kw)
        else:
            self.fail_unexpected(cmd)
        return subprocess.CompletedProcess(cmd, 0, output, b"")

    def fail_unexpected(self, cmd):
        raise AssertionError(f"unexpected external command {cmd}")

    @unittest.skipUnless((r.PUBLIC / "score.py").is_file(), "external v5 scorer unavailable")
    def test_four_waves_real_scorer(self):
        self.setup_failures = 1
        r.supervise(self.args)
        self.assertEqual(self.attempts, {i: 2 if i == 1 else 1 for i in range(16)})
        rows = r.read(self.out / "cells.json")
        self.assertEqual([{k: row[k] for k in self.order[0]} for row in rows], self.order)
        self.assertNotIn("synthetic", self.capture.getvalue())
        self.assertEqual(len(self.capture.getvalue().splitlines()), 32)
        self.assertEqual(len((self.out / "requests.jsonl").read_text().splitlines()), 16)
        for w in range(4):
            pos = self.trace.index
            slots = range(4*w, 4*w+4)
            pre, post = pos(f"wave_{w}_pre_route"), pos(f"wave_{w}_post_route")
            self.assertEqual(len({rows[i]["t0"] for i in slots}), 1)
            self.assertEqual(len({rows[i]["disclosed_at"] for i in slots}), 1)
            self.assertLess(max(pos(("ready", i)) for i in slots),
                            min(pos(("execute", i)) for i in slots))
            for i in slots:
                key = rows[i]["task_id"]
                self.assertEqual(rows[i]["concurrency"], 4)
                events = [pos(("load", key)), pos(("--offline", key)), pre, pos(("ready", i)),
                          pos(("execute", i)), pos(("closed", i)), pos(("stop", i)),
                          pos(("commit", i)), pos(("removed", i)), post, pos(("grade", i, 0)),
                          pos(("grade", i, 1)), pos(("rm", i)), pos(("--release", key))]
                self.assertEqual(events, sorted(events))
                if w < 3:
                    self.assertLess(events[-1], pos(("ready", 4*w+4)))
                snap = r.read(self.out / "results" / str(i) / "snapshot.json")
                self.assertEqual(snap["snapshot"], rows[i]["snapshot"])
                self.assertEqual(snap["parent_image_id"], IMAGE)
        score = r.read(self.out / "summary.json")
        self.assertIs(score["receipts_verified"], True)
        self.assertEqual(score["award"], "GOLD")
        self.assertEqual(score["stock"], dict(solves=5, tokens=1920, nano_usd=23168000, p50_ms=8000))
        self.assertEqual(score["rw_loop"], dict(solves=6, tokens=960, nano_usd=11584000, p50_ms=4000))
        self.assertEqual((score["wins"], score["losses"], score["mcnemar_exact_two_sided"]), (1, 0, 1))
        self.assertEqual(score["paired_bootstrap_95_delta"], dict(
            solves=[0, 3], tokens=[-960]*2, nano_usd=[-11584000]*2, p50_ms=[-4000]*2))
        for line in (self.out / "SHA256SUMS").read_text().splitlines():
            checksum, rel = line.split("  ")
            self.assertEqual(r.sha(self.out / rel), checksum)

    @unittest.skipUnless((V6_PUBLIC / "score.py").is_file(), "external v6 scorer unavailable")
    def test_v6_real_scorer(self):
        self.make_kit("6.0", V6_PUBLIC)
        self.py = None
        r.supervise(self.args)
        self.assertTrue(r.read(self.out / "summary.json")["receipts_verified"])
        self.assertEqual(r.read(self.out / "manifest.json")["route"]["contract"], "6.0")
        for row in r.read(self.out / "cells.json"):
            self.assertEqual(row["contract"], "6.0")
            self.assertEqual(row["transport_mode"], "static-musl-helper")
            dest = self.out / "results" / str(row["slot"])
            self.assertEqual(r.read(dest / "broker.json")["contract"], "6.0")
        events = [json.loads(line) for line in (self.out / "events.jsonl").read_text().splitlines()]
        self.assertEqual([e["transport_mode"] for e in events if e["phase"] != "verified"],
                         ["static-musl-helper"] * 32)

    def test_freeze_bundle(self):
        self.args.freeze = True
        r.supervise(self.args)
        self.assertFalse(self.trace)
        doc = r.read(self.out / "implementation-freeze.json")
        manifest = r.read(self.out / "manifest.json")
        digest = r.sha(self.args.guest_helper)
        self.assertEqual(doc["guest_helper_sha256"], digest)
        self.assertEqual(manifest["guest_helper_sha256"], digest)
        sums = (self.out / "SHA256SUMS").read_text().splitlines()
        for name in ("runner/helper/main.rs", "runner/helper/BUILD.sh", "solvers/rw-guest-helper"):
            path = self.out / name
            self.assertEqual(doc["files"][str(path.resolve())], r.sha(path))
            self.assertIn(f"{r.sha(path)}  {name}", sums)

    def test_helper_tampering(self):
        for path in (self.args.guest_helper, r.HERE / "helper/main.rs", r.HERE / "helper/BUILD.sh"):
            with self.subTest(path=path):
                original = path.read_bytes()
                path.write_bytes(original + b"changed")
                with self.assertRaisesRegex(ValueError, "not frozen"):
                    r.verify_freeze(self.args)
                path.write_bytes(original)

    def test_inconsistent_declared_helper_digest(self):
        freeze = self.lock / "implementation-freeze.json"
        r.save(freeze, dict(r.read(freeze), guest_helper_sha256="0" * 64))
        activation = self.lock / "activation.json"
        r.save(activation, dict(r.read(activation), sha256={freeze.name: r.sha(freeze)}))
        with self.assertRaisesRegex(ValueError, "helper digest changed"):
            r.verify_freeze(self.args)

    def test_smoke_only(self):
        self.make_kit("6.0", V6_PUBLIC)
        self.args.smoke = True
        shutil.rmtree(self.lock)
        r.supervise(self.args)
        rows = r.read(self.out / "cells.json")
        self.assertEqual([(row["task_id"], row["arm"], row["concurrency"]) for row in rows],
                         [("smoke", "stock", 2), ("smoke", "rw-loop", 2)])
        self.assertTrue(all(row["contract"] == "6.0" and row["transport_mode"] == "python3"
                            for row in rows))
        for name in ("manifest.json", "implementation-freeze.json"):
            self.assertEqual(r.read(self.out / name)["guest_helper_sha256"], r.sha(self.args.guest_helper))
        self.assertEqual(self.trace[-1], ("--release", "smoke"))
        self.assertEqual(sum(e[0] == "grade" for e in self.trace), 4)
        self.assertIn('"errors": []', self.capture.getvalue())

    def test_preflight_no_disclosure(self):
        self.args.preflight_only = True
        (self.lock / "lock.json").unlink()
        with patch.object(r, "preflight") as probe:
            r.supervise(self.args)
            probe.assert_called_once()
        self.assertFalse(self.attempts)
        self.assertNotIn(("execute", 0), self.trace)

    def test_setup_abort_breaks_barrier(self):
        self.setup_failures = 2
        with self.assertRaises((threading.BrokenBarrierError, OSError)):
            r.supervise(self.args)
        self.assertEqual(self.attempts[1], 2)
        self.assertFalse(any(e[0] == "execute" for e in self.trace))

    def test_no_retry_after_disclosure(self):
        with patch.object(r, "execute", side_effect=OSError("after release")):
            with self.assertRaises((OSError, threading.BrokenBarrierError)):
                r.supervise(self.args)
        self.assertEqual(self.attempts, {i: 1 for i in range(4)})
        self.assertNotIn(("grade", 0, 0), self.trace)

    def test_drift_prevents_grading(self):
        with patch.object(r, "verify_route", side_effect=[("route", "stable"), ValueError("drift")]):
            with self.assertRaisesRegex(ValueError, "drift"):
                r.supervise(self.args)
        self.assertNotIn(("grade", 0, 0), self.trace)
        self.assertNotIn(("rm", 0), self.trace)

    def test_replay_mismatch_retains_snapshot(self):
        self.bad_grade = {"reward": 0}
        with self.assertRaisesRegex(ValueError, "replay mismatch"):
            r.supervise(self.args)
        self.assertNotIn(("rm", 0), self.trace)
        self.assertFalse((self.out / "summary.json").exists())

    def test_later_failure_still_removes_verified_snapshot(self):
        grade = r.grade
        def fail_second(args, task, row):
            if row["slot"] == 1:
                self.bad_grade = {"reward": 0}
            return grade(args, task, row)
        with patch.object(r, "grade", fail_second), self.assertRaisesRegex(ValueError, "replay mismatch"):
            r.supervise(self.args)
        self.assertIn(("rm", 0), self.trace)
        self.assertNotIn(("rm", 1), self.trace)

    def test_invalid_replay_duration(self):
        self.bad_grade = {"elapsed_ms": 25001}
        with self.assertRaisesRegex(ValueError, "invalid verifier"):
            r.supervise(self.args)

    def test_tampered_freeze(self):
        self.args.rw_bin.write_text("changed")
        with self.assertRaisesRegex(ValueError, "not frozen"):
            r.supervise(self.args)
        self.assertFalse(self.trace)

    def test_freeze_rechecked_after_run(self):
        def tamper(*args):
            self.args.rg_bin.write_text("changed")
            return [], "stable"
        with patch.object(r, "wave", side_effect=tamper):
            with self.assertRaisesRegex(ValueError, "not frozen"):
                r.supervise(self.args)
        self.assertFalse((self.out / "summary.json").exists())

    def test_order_tampering(self):
        r.save(self.lock / "order.json", self.order[::-1])
        with self.assertRaisesRegex(ValueError, "schedule"):
            r.supervise(self.args)
        self.assertFalse(self.trace)

    def test_v6_order_bytes_and_stock_host(self):
        self.make_kit("6.0", V6_PUBLIC)
        with (self.lock / "order.json").open("a") as f:
            f.write("\n")
        with self.assertRaisesRegex(ValueError, "schedule digest"):
            r.schedule(self.args)
        self.args.codex_host_bin.write_text("changed")
        with self.assertRaisesRegex(ValueError, "stock host changed"):
            r.verify_freeze(self.args)


if __name__ == "__main__":
    unittest.main()
