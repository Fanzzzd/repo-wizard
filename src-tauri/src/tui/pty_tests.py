"""Exercise the release binary with python3 -B src-tauri/src/tui/pty_tests.py PATH_TO_RW [SCENARIO...].

Without a scenario name it runs all of them. Each one starts from its own empty
folder and state, so cargo runs them side by side, one test per scenario.
"""

import codecs
import fcntl
import json
import os
from pathlib import Path
import re
import select
import signal
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import termios
import time

RW = str(Path(sys.argv[1]).resolve())
LIBTEST = "--libtest" in sys.argv
CSI = re.compile(rb"\033\[[0-9;?<>=]*[ -/]*[@-~]")
PARTIAL_CSI = re.compile(rb"\033(?:\[[0-9;?<>=]*[ -/]*)?\Z")
AGENT = r'''#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
for line in sys.stdin:
    msg = json.loads(line)
    method = msg["method"]
    if method == "initialize":
        data = {"protocolVersion":1}
    elif method == "session/new":
        assert os.path.samefile(msg["params"]["cwd"], os.getcwd())
        assert Path.cwd().name.startswith("agent-")
        data = {"sessionId":"local"}
    elif method == "session/prompt":
        goal = msg["params"]["prompt"][0]["text"]
        with open(os.environ["OBSERVED"], "a") as log:
            print(json.dumps([goal, os.getcwd(), os.getpid()]),file=log)
        if ". wait" in goal and "+ clean" not in goal:
            Path("data").write_text("transient")
            time.sleep(40)
        if "+ clean" in goal:
            assert "transient" not in Path("data").read_text()
        if ". fail-check" in goal:
            Path("hidden").write_text("fail")
        if ". protected" in goal:
            for f in Path("tests").glob("test_*_integration.py"):
                f.write_text("updated")
        else:
            f = Path("data")
            f.write_text(f.read_text() + "!")
            f.chmod(0o755)
        for kind in ["agent_message_chunk","agent_thought_chunk"]:
            print(json.dumps(dict(jsonrpc="2.0",method="session/update",params=dict(update=dict(
                sessionUpdate=kind,content=dict(type="text",text="hello\x1b]52;c;unsafe\x07"))))),flush=True)
        data = {"stopReason":"end_turn"}
    else:
        raise AssertionError(method)
    print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":data}),flush=True)
'''


class Terminal:
    def __init__(self, *args, controlling=False, size=(100, 28), environ=None):
        self.master, self.slave = os.openpty()
        self.original = termios.tcgetattr(self.slave)
        self.size(*size)
        env = dict(os.environ if environ is None else environ,
                   SHELL=str(shell), TERM="xterm-256color", NO_COLOR="1",
                   OBSERVED=str(observed), RW_STATE_DIR=str(state))
        argv = ["tui", "--repo", str(root), "--agent", str(agent), "--verify",
                "test -f setup && test ! -f hidden && echo '1 passed'", "--setup",
                "touch setup", "--max-tries", "1", *args]
        if LIBTEST:
            env["RW_TUI_TEST_ARGS"] = json.dumps(argv[1:])
            argv = ["--exact", "tui::tests::terminal_child", "--nocapture"]
        # A controlling terminal makes the kernel send SIGHUP when it goes away.
        claim = (lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0)) if controlling else None
        self.proc = subprocess.Popen([RW, *argv], stdin=self.slave, stdout=self.slave,
                                     stderr=self.slave, start_new_session=True, env=env,
                                     preexec_fn=claim)
        self.data = b""
        self.pending = b""
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self.mark = 0
        self.x=self.y=0
        self.canvas={}

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait()
        if self.master is not None:
            os.close(self.master)
        os.close(self.slave)

    def hang_up(self):
        """The window closes or the connection drops: the pty master goes away."""
        os.close(self.master)
        self.master = None

    def size(self, cols, rows):
        self.canvas={}
        fcntl.ioctl(self.slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def send(self, data):
        self.mark = len(self.data)
        os.write(self.master, data)

    def read(self):
        if select.select([self.master], [], [], 0.04)[0]:
            chunk = os.read(self.master, 65536)
            if not chunk:
                return False
            previous = len(self.data)
            self.data += chunk
            # A PTY read can split a cursor command or a UTF-8 character.
            chunk = self.pending + chunk
            partial = PARTIAL_CSI.search(chunk)
            self.pending = partial.group() if partial else b""
            if partial:
                chunk = chunk[:partial.start()]
            # Ratatui sends only changed cells. Reassemble absolute cursor writes.
            def draw(text):
                for ch in self.decoder.decode(text):
                    if ch=="\r": self.x=0
                    elif ch=="\n": self.y+=1
                    else:
                        self.canvas[(self.x,self.y)]=ch
                        self.x+=1
            offset=0
            for seq in CSI.finditer(chunk):
                draw(chunk[offset:seq.start()])
                code=seq[0]
                if code.endswith(b"H") and b";" in code:
                    self.y,self.x=map(int,code[2:-1].split(b";"))
                if code.endswith(b"2J"):
                    self.canvas={}
                offset=seq.end()
            draw(chunk[offset:])
            if b"\033[?u\033[c" in self.data[max(0, previous-6):]:
                os.write(self.master, b"\033[?1u\033[?1;2c")

        return True

    def wait(self, condition):
        deadline = time.monotonic() + 10
        while not condition():
            self.read()
            if time.monotonic() > deadline:
                raise AssertionError(CSI.sub(b"", self.data[-1300:]))

    def expect(self, text):
        def match():
            if len(self.data)<=self.mark: return False
            plain=CSI.sub(b"",self.data[self.mark:]).replace(b" ",b"")
            if text.replace(b" ",b"") in plain: return True
            view="".join(self.canvas.get((x,y)," ") for y in range(1,35) for x in range(1,121))
            return text.replace(b" ",b"") in view.encode().replace(b" ",b"")
        self.wait(match)

    def restored(self, code=0):
        self.wait(lambda: self.proc.poll() is not None)
        while select.select([self.master], [], [], 0)[0] and self.read():
            pass
        assert self.proc.returncode == code, self.data[-800:]
        assert termios.tcgetattr(self.slave) == self.original
        for start, stop in [(b"?1049h", b"?1049l"), (b"?25l", b"?25h"),
                            (b"?2004h", b"?2004l"), (b">3u", b"<1u")]:
            assert self.data.rfind(stop) > self.data.rfind(start) >= 0, (start, self.data[-400:])
        assert b"unsafe" not in self.data and b"38;2;" not in self.data


keys = b"dfuqatcey?"
enter = b"\r"
clear = b"\x15"
esc = b"\x1b"


KEEP = "Keep every earlier instruction the current one does not change."
SET_ASIDE = "An earlier attempt at this instruction was set aside. Do it a different way."


def sent():
    return [json.loads(line) for line in observed.read_text().splitlines()] if observed.exists() else []


def brief():
    return sent()[-1][0]


def task():
    folder = next(state.glob("*/active_task.json"))
    return json.loads((folder.parent / "tasks" / (json.loads(folder.read_text())+".json")).read_text())


def current(n):
    snapshot = task()
    return snapshot["active"] is None and any(
        s["ordinal"] == n and s["id"] == snapshot["pointer"] for s in snapshot["steps"])


def typed(t):
    for c in keys:
        t.send(bytes([c]))
        t.wait(lambda: any(bytes([c])+cursor in CSI.sub(b"",t.data[t.mark:]) for cursor in [b"_","█".encode()]))
    t.send(clear + enter)


def finish(t, key=b"/quit\r"):
    t.send(key)
    t.restored()


def confirm(t, command):
    t.send(command + enter)
    t.expect(b"y confirm")
    t.send(b"y")


def lifecycle():
    data = root / "data"
    original = data.stat().st_mtime_ns
    with Terminal("--ascii", "--color", "never") as t:
        t.expect(b"Describe the change")
        with Terminal() as second:
            second.expect(b"rw tui, pid")
            second.wait(lambda: second.proc.poll() is not None)
            assert second.proc.returncode != 0
        if not LIBTEST:
            other = subprocess.run([RW,"run","test","--repo",str(root),"--agent",str(agent)],
                                   capture_output=True, env=dict(os.environ,RW_STATE_DIR=str(state)))
            assert other.returncode == 14 and b"rw tui, pid" in other.stderr
        t.send(b"/foo\r")
        t.expect(b"Unknown command")
        t.send(clear+enter)
        typed(t)
        t.send(keys+b"\n\x1b[13;2u\x1b[200~one\ntwo\x1b[201~")
        t.expect(b"two")
        assert not observed.exists()
        t.send(enter)
        t.expect(b"Trust this folder?")
        t.send(enter)
        t.expect(b"two")
        assert not observed.exists()
        t.send(enter)
        t.expect(b"Trust this folder?")
        t.send(b"y\r\r")
        t.expect(b"passed in a fresh copy")
        t.expect(b"1 file pending")
        t.expect(b"1 test . exit 0")
        t.expect(b"writes 1 file to")
        assert "dfuqatcey?\n\none\ntwo" in json.loads(observed.read_text().splitlines()[0])[0]
        typed(t)
        t.send(b"\x1b[200~/accept\ny\n\x1b[201~\r")
        t.expect(b"commands cannot run")
        t.send(clear+b"/accept\r")
        t.expect(b"y confirm")
        t.send(b"\x1b[200~y\x1b[201~\r")
        t.expect(b"Enter send")
        assert data.stat().st_mtime_ns == original and not (root / "setup").exists()
        t.send(b"wait\r")
        t.wait(lambda: len(observed.read_text().splitlines()) == 2)
        typed(t)
        t.size(50, 12)
        t.proc.send_signal(signal.SIGWINCH)
        t.expect(b"Resize to at least")
        t.size(60, 16)
        t.proc.send_signal(signal.SIGWINCH)
        t.expect(b"Working")
        t.send(b"clean\r")
        t.wait(lambda: current(2))
        t.expect(b"/accept writes")
        assert len(observed.read_text().splitlines()) == 3
        assert task()["steps"][-1]["amendments"] == ["clean"]
        for cmd, expected in [(b"/diff",b"base!!"),(b"/latest",b"This step"),
                              (b"/diff step",b"This step"),(b"/files",b"modify"),
                              (b"/output",b"passed"),(b"/history",b"Published")]:
            t.send(cmd+enter)
            t.expect(expected)
            if cmd==b"/diff":
                t.send(b"\t")
                t.expect(b"This step")
                t.send(b"\x1b[6~\x1b[5~\x1b[B\x1b[A\x1b[D\x1b[Cdfu")
            t.send(esc)
            t.expect(b"Enter send")
        t.send(b"\x1b[A")
        t.expect(b"Preview step")
        typed(t)
        t.send(esc)
        t.expect(b"Enter send")
        for name, n in [(b"/back",1),(b"/redo",2),(b"/use 1",1)]:
            t.send(name+enter)
            t.wait(lambda: current(n))
        t.send(b"fork\r")
        t.wait(lambda: current(3))
        t.expect(b"/accept writes")
        assert "wait" not in json.loads(observed.read_text().splitlines()[-1])[0]
        assert data.stat().st_mtime_ns == original
        finish(t)
    with Terminal() as t:
        t.expect(b"fork")
        assert current(3)
        t.send(b"/check\r")
        t.wait(lambda: task()["steps"][-1]["checks"] and current(3))
        t.expect(b"/accept writes")
        confirm(t,b"/accept")
        t.expect(b"Undo is available")
        typed(t)
        assert data.read_text() == "base!!" and data.stat().st_mode & 0o777 == 0o755
        t.send(b"continue\r")
        t.wait(lambda: current(4))
        t.expect(b"/accept writes")
        assert "[already in the folder]" in json.loads(observed.read_text().splitlines()[-1])[0]
        assert data.read_text() == "base!!"
        t.send(b"/back\r")
        t.expect(b"Undo is available")
        confirm(t,b"/undo-write")
        t.expect(b"Files restored")
        assert data.read_text() == "base" and data.stat().st_mode & 0o777 == 0o640
        t.send(b"/help\r")
        t.expect(b"List changed files")
        t.send(esc)
        t.expect(b"Enter send")
        t.send(b"/shell\r")
        t.expect(b"cooked shell")
        t.mark = t.data.rfind(b"cooked shell")
        # The screen from before the shell still shows the heading, so wait
        # for the terminal to be taken back. Keys sent sooner land in the
        # shell's cooked mode, where Enter arrives as a line feed.
        t.wait(lambda: b"?1049h" in t.data[t.mark:])
        t.expect(b"Describe the change")
        n=len(observed.read_text().splitlines())
        t.send(b"wait\r")
        t.wait(lambda:len(observed.read_text().splitlines())>n)
        t.send(b"draft")
        t.expect(b"t"+"█".encode())
        t.send(esc)
        t.expect(b"Cancelled")
        assert not list(state.glob("*/copies"))
        finish(t,b"\x04")


def recovery():
    with Terminal("--goal","wait") as t:
        t.expect(b"wait")
        n = len(observed.read_text().splitlines())
        t.send(enter)
        t.wait(lambda: len(observed.read_text().splitlines()) > n)
        t.proc.kill()
        t.proc.wait()
    with Terminal() as t:
        t.expect(b"previous session ended")
        assert not list(state.glob("*/copies"))
        assert task()["last_attempt"]["verdict_id"] == "run_stopped"
        finish(t,clear+b"/quit\r")


def external_edit_recovery(phase, command, clean):
    root.mkdir()
    data = root / "data"
    data.write_text("base")
    env = dict(clean, OBSERVED=str(observed), RW_STATE_DIR=str(state))
    run = ["run", "change", "--agent", str(agent), "--verify", "echo '1 passed'"]

    def cli(*args):
        return subprocess.run([RW, *args], cwd=root, env=env, capture_output=True,
                              text=True, timeout=15)

    # Resume a real trial from the durable state just before a file replacement.
    undoing = phase == "undoing"
    initial = cli(*run, "--trust", "--json", *(["--apply"] if undoing else []))
    assert initial.returncode == 0, initial.stderr
    trial = json.loads(initial.stdout)["run_id"]
    folder = next(state.glob("*/last.json")).parent
    journal = state / f"trial-{trial}.json"
    journal.write_text(json.dumps(dict(json.loads(journal.read_text()), phase=phase)))
    (folder / "active.json").write_text(json.dumps(trial))
    data.write_text("outside")

    def notice():
        backup, = (folder / "recovery-backups" / trial).iterdir()
        assert (backup / "data").read_text() == "outside"
        return f"Saved external edits in {backup}."

    if command == "tui":
        with Terminal(environ=clean) as t:
            t.expect(b"Saved external edits in")
            if not undoing:
                t.expect(b"Describe the change")
            expected = notice().replace(" ", "")
            t.wait(lambda: expected in "".join(
                t.canvas.get((x, y), "") for y in range(1, 29) for x in range(1, 101)
            ).replace(" ", ""))
            finish(t)
    else:
        if command == "undo":
            result = cli("undo")
            if undoing:
                assert result.returncode == 0 and f"Restored the original files for {trial}." in result.stdout
            else:
                assert result.returncode == 2 and "No applied trial in this folder." in result.stderr
        else:
            result = cli(*run, *(["--json"] if command == "json" else []))
            assert result.returncode == 0, result.stderr
            if command == "json":
                assert json.loads(result.stdout)["verdict_id"] == "passed"
        assert result.stderr.splitlines().count(notice()) == 1, result.stderr
        assert "Saved external edits" not in result.stdout
    assert data.read_text() == ("base!" if undoing and command != "undo" else "base")


def gone(pid):
    deadline = time.monotonic() + 2
    while True:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        assert time.monotonic() < deadline, f"agent {pid} outlived its session"
        time.sleep(0.05)


def hangup():
    """Losing the terminal ends the session cleanly, idle or mid-run, with or without SIGHUP."""
    for controlling in [False, True]:
        for busy in [True, False]:
            pid = None
            with Terminal("--new", "--trust", controlling=controlling) as t:
                t.expect(b"Describe the change")
                if busy:
                    n = len(sent())
                    t.send(b"wait\r")
                    t.wait(lambda: len(sent()) > n)
                    pid = sent()[-1][2]
                    os.kill(pid, 0)
                t.hang_up()
                started = time.monotonic()
                code = t.proc.wait(timeout=5)
                assert time.monotonic() - started < 5
                # The test harness wraps the session, so only the real binary reports the code.
                assert LIBTEST or code == 129, code
                # The session itself stopped the run. Nothing waits for the next start.
                assert not list(state.glob("*/copies/*"))
                snapshot = task()
                assert snapshot["active"] is None
                if busy:
                    assert snapshot["last_attempt"]["verdict_id"] == "run_stopped"
                    assert snapshot["steps"][-1]["state"] == "failed"
                    gone(pid)
            # The folder lock went with it: the next session opens.
            with Terminal() as t:
                t.expect(b"Run stopped" if busy else b"Describe the change")
                t.expect(b"Enter send")
                assert t.proc.poll() is None
                finish(t, clear + b"/quit\r")


def commands():
    data = root / "data"
    with Terminal("--new", "--trust") as t:
        t.expect(b"Describe the change")
        t.send(b"fail-check\r")
        t.expect(b"The check failed")
        typed(t)
        t.send(b"/accept\r")
        t.expect(b"No passing check")
        confirm(t,b"/accept anyway")
        t.expect(b"Undo is available")
        confirm(t,b"/undo")
        t.expect(b"Files restored")
        assert data.read_text()=="base"
        t.send(b"change\r")
        t.expect(b"/accept writes")
        t.send(b"/retry\r")
        t.wait(lambda: current(3))
        t.expect(b"/accept writes")
        assert brief().endswith("3. change\n" + KEEP + "\n" + SET_ASIDE)
        retried = task()["steps"][-1]
        assert retried["retry_of"] and "replay_of" not in retried
        data.write_text("outside")
        confirm(t,b"/accept")
        t.expect(b"folder changed")
        assert data.read_text()=="outside"
        # Running a stale step again repeats the request. It is not a retry.
        t.send(b"/retry\r")
        t.wait(lambda: current(4))
        t.expect(b"/accept writes")
        assert brief().endswith("4. change\n" + KEEP)
        replayed = task()["steps"][-1]
        assert replayed["replay_of"] and not replayed["retry_of"]
        # With a second step pending on top, a replay folds the first one in
        # and tells the agent its copy lacks that work.
        t.send(b"more\r")
        t.wait(lambda: current(5))
        t.expect(b"/accept writes")
        data.write_text("elsewhere")
        confirm(t,b"/accept")
        t.expect(b"folder changed")
        t.send(b"/retry\r")
        t.wait(lambda: current(6))
        t.expect(b"/accept writes")
        assert brief().endswith(
            "4. change\nCurrent instruction:\n6. more\n" + KEEP + "\nThe folder changed, so the "
            "working directory does not contain instruction 4. Apply it together with the "
            "current instruction.")
        assert task()["steps"][-1]["replayed"] == ["4. change"]
        assert data.read_text()=="elsewhere"
        confirm(t,b"/clear")
        t.expect(b"Session cleared")
        finish(t)


def protected_paths():
    names = "checkout coupons currency discount payment receipts returns shipping".split()
    paths = [f"tests/test_{name}_integration.py" for name in names]
    (root / "tests").mkdir()
    for path in paths:
        (root / path).write_text("initial")

    def visible(t):
        # Inspect the current screen, including filenames split across rows.
        screen = "".join(t.canvas[pos] for pos in sorted(t.canvas, key=lambda pos: (pos[1], pos[0])))
        return "".join(screen.split())

    def check_sheet(t):
        sentence = "The check passed with protected edits to " + ", ".join(paths) + "."
        t.wait(lambda: sentence.replace(" ", "") in visible(t) and "/acceptanywaywrites8files" in visible(t))

    with Terminal("--trust", "--color", "never", size=(60, 16)) as t:
        t.expect(b"Describe the change")
        t.send(b"protected\r")
        check_sheet(t)
        for size in [(80, 24), (60, 16)]:
            t.size(*size)
            t.proc.send_signal(signal.SIGWINCH)
            check_sheet(t)
        t.send(b"/accept anyway\r")
        t.expect(b"y confirm")
        assert all(path in visible(t) for path in paths) or "Escthen/output" in visible(t)
        t.send(enter)
        check_sheet(t)
        finish(t)
    with Terminal("--ascii", size=(60, 16)) as t:
        check_sheet(t)
        finish(t)
    assert all((root / path).read_text() == "initial" for path in paths)


def deleted_task_recovery():
    with Terminal("--trust") as t:
        t.expect(b"Describe the change")
        t.send(b"change\r")
        t.expect(b"/accept writes")
        confirm(t, b"/accept")
        t.expect(b"Undo is available")
        finish(t)
    closed = task()
    closed.update(closed=True, pointer=None, redo=[], last_attempt=None, displaced=None)
    active = next(state.glob("*/active_task.json"))
    folder = active.parent
    index = folder / "tasks" / (closed["id"] + ".json")
    last = folder / "last.json"
    applied = folder / "applied.json"
    journal = state / ("trial-" + json.loads(applied.read_text()) + ".json")
    ready = state / ("trial-" + closed["steps"][0]["run_id"] + ".json")
    original = {p: p.read_bytes() for p in (last, ready, active, journal, applied)}
    # Resume from each prefix of the cleanup, then recover an interrupted
    # Undo that republishes the journal after the index has disappeared.
    for stage in range(5):
        if stage < 4:
            index.write_text(json.dumps(closed))
            for i, path in enumerate((last, ready, active)):
                if i >= stage:
                    path.write_bytes(original[path])
                else:
                    path.unlink(missing_ok=True)
        else:
            interrupted = json.loads(journal.read_bytes())
            interrupted["phase"] = "undoing"
            journal.write_text(json.dumps(interrupted))
            (folder / "active.json").write_bytes(original[applied])
        with Terminal() as t:
            t.expect(b"Describe the change")
            fresh = task()
            assert fresh["id"] != closed["id"] and not fresh["steps"] and not fresh["writes"]
            assert not index.exists() and not ready.exists()
            assert original[applied] == applied.read_bytes()
            if stage < 4:
                assert not last.exists() and original[journal] == journal.read_bytes()
            else:
                assert last.read_bytes() == applied.read_bytes()
            finish(t)
        (folder / "tasks" / (fresh["id"] + ".json")).unlink()
        active.unlink()


def endings():
    """Every way to leave a session restores the terminal."""
    hangup()
    for action in [b"/quit\r", b"\x04", b"\x03\x03", signal.SIGINT, signal.SIGHUP, signal.SIGTERM]:
        with Terminal() as t:
            t.expect(b"Describe the change")
            if isinstance(action, bytes):
                t.send(action)
            else:
                t.proc.send_signal(action)
            t.restored()
    if LIBTEST:
        with Terminal("--panic-test") as t:
            t.expect(b"panic hook probe")
            t.restored(101)


def sessions():
    lifecycle()
    recovery()


def protected():
    """Protected edits, then recovery of a folder whose saved state is damaged."""
    global root, state
    protected_paths()
    if LIBTEST:
        return
    next(state.glob("*/active_task.json")).with_name("active.json").write_text(json.dumps("invalid/id"))
    broken = root
    root = base/"healthy"
    root.mkdir()
    # An unrelated exported value can redact part of the temporary path.
    clean = {k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR", "LANG") if k in os.environ}
    with Terminal(environ=clean) as t:
        t.expect(b"Describe the change")
        assert str(broken).encode() in t.data and b"Invalid trial id." in t.data
        finish(t)
    for phase in ("applying", "undoing"):
        for command in ("undo", "run", "json", "tui"):
            root = base / f"{phase}-{command}"
            state = base / f"{phase}-{command}-state"
            external_edit_recovery(phase, command, clean)


SCENARIOS = dict(sessions=sessions, commands=commands, endings=endings,
                 deletion=deleted_task_recovery, protected=protected)
for name in [a for a in sys.argv[2:] if a != "--libtest"] or SCENARIOS:
    with TemporaryDirectory() as temp:
        base = Path(temp).resolve()
        root, state, observed = base/"project", base/"state", base/"log"
        root.mkdir()
        (root/"data").write_text("base")
        (root/"data").chmod(0o640)
        agent, shell = base/"agent", base/"shell"
        agent.write_text(AGENT)
        shell.write_text("#!/bin/sh\nstty -a | grep -q ' -icanon' || echo cooked shell\n")
        agent.chmod(0o755)
        shell.chmod(0o755)
        SCENARIOS[name]()
        print(f"Terminal {name} passed", flush=True)
