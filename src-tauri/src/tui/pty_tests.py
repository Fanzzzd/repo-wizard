"""Exercise the release binary with python3 -B src-tauri/src/tui/pty_tests.py PATH_TO_RW."""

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
        if goal == "wait":
            time.sleep(40)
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
    def __init__(self, *args):
        self.master, self.slave = os.openpty()
        self.original = termios.tcgetattr(self.slave)
        self.size(100, 28)
        env = dict(os.environ, SHELL=str(shell), TERM="xterm-256color", NO_COLOR="1",
                   OBSERVED=str(observed), RW_STATE_DIR=str(state))
        argv = ["tui", "--repo", str(root), "--agent", str(agent), "--verify",
                "test -f setup && test ! -f hidden && echo '1 passed'", "--setup",
                "touch setup", "--max-tries", "1", *args]
        if LIBTEST:
            env["RW_TUI_TEST_ARGS"] = json.dumps(argv[1:])
            argv = ["--exact", "tui::tests::terminal_child", "--nocapture"]
        self.proc = subprocess.Popen([RW, *argv], stdin=self.slave, stdout=self.slave,
                                     stderr=self.slave, start_new_session=True, env=env)
        self.data = b""
        self.mark = 0

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait()
        os.close(self.master)
        os.close(self.slave)

    def size(self, cols, rows):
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
            if b"\033[?u\033[c" in self.data[max(0, previous-6):]:
                os.write(self.master, b"\033[?1u\033[?1;2c")

        return True

    def wait(self, condition):
        deadline = time.monotonic() + 10
        while not condition():
            self.read()
            if time.monotonic() > deadline:
                raise AssertionError(CSI.sub(b"", self.data[-1800:]))

    def expect(self, text):
        self.wait(lambda: text.replace(b" ", b"") in CSI.sub(b"", self.data[self.mark:]).replace(b" ", b""))

    def restored(self, code=0):
        self.wait(lambda: self.proc.poll() is not None)
        while select.select([self.master], [], [], 0)[0] and self.read():
            pass
        assert self.proc.returncode == code, self.data[-800:]
        assert termios.tcgetattr(self.slave) == self.original
        for start, stop in [(b"?1049h", b"?1049l"), (b"?25l", b"?25h"),
                            (b"?2004h", b"?2004l"), (b">1u", b"<1u")]:
            assert self.data.rfind(stop) > self.data.rfind(start) >= 0, (start, self.data[-400:])
        assert b"unsafe" not in self.data and b"38;2;" not in self.data


def lifecycle():
    data = root / "data"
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
        t.send(b"\x15dfuqat?\n\x1b[13;2u\x1b[200~one\ntwo\x1b[201~")
        t.expect(b"two")
        assert not observed.exists()
        t.send(b"\r")
        t.expect(b"Trust this folder?")
        t.send(b"n")
        t.expect(b"two")
        assert not observed.exists()
        t.send(b"\r")
        t.expect(b"Trust this folder?")
        t.send(b"y")
        t.expect(b"After Accept")
        assert json.loads(observed.read_text().splitlines()[0])[0] == "dfuqat?\n\none\ntwo"
        assert data.read_text() == "base" and not (root / "setup").exists()
        t.send(b"eagain\r")
        t.wait(lambda: len(observed.read_text().splitlines()) == 2)
        t.expect(b"After Accept")
        assert data.read_text() == "base"
        t.send(b"d")
        t.expect(b"base!!")
        t.send(b"f")
        t.expect(b"modify")
        t.send(b"\r")
        t.expect(b"Undo is available")
        assert data.read_text() == "base!!" and data.stat().st_mode & 0o777 == 0o755
        t.send(b"c")
        t.expect(b"Undo is available")
        t.send(b"t")
        t.expect(b"cooked shell")
        t.mark = t.data.rfind(b"cooked shell")
        t.expect(b"Undo is available")
        t.send(b"u")
        t.expect(b"restored")
        assert data.read_text() == "base" and data.stat().st_mode & 0o777 == 0o640
        t.send(b"/help\r")
        t.expect(b"List changed files")
        t.send(b"q/shell\r")
        t.expect(b"cooked shell")
        t.mark = t.data.rfind(b"cooked shell")
        t.expect(b"Describe the change")
        t.send(b"wait\r")
        t.wait(lambda: len(observed.read_text().splitlines()) == 3)
        t.size(50, 12)
        t.proc.send_signal(signal.SIGWINCH)
        t.expect(b"Resize to at least")
        t.size(60, 16)
        t.proc.send_signal(signal.SIGWINCH)
        t.expect(b"Working")
        t.send(b"\x1b")
        t.expect(b"Cancelled")
        assert not list(state.glob("*/copies"))
        t.send(b"q")
        t.restored()


def recovery():
    with Terminal("--goal","wait") as t:
        t.expect(b"wait")
        n = len(observed.read_text().splitlines())
        t.send(b"\r")
        t.wait(lambda: len(observed.read_text().splitlines()) > n)
        t.proc.kill()
        t.proc.wait()
    with Terminal() as t:
        t.expect(b"previous session ended")
        assert not list(state.glob("*/copies"))
        t.send(b"\r/quit\r")
        t.restored()


def commands():
    data = root / "data"
    with Terminal("--goal", "change") as t:
        t.expect(b"change")
        t.send(b"\r")
        t.expect(b"After Accept")
        t.send(b"\r")
        t.expect(b"Undo is available")
        t.send(b"\r")
        t.expect(b"Kept.")
        for name, marker in [(b"/diff", b"Diff 1/1"), (b"/files", b"modify")]:
            t.send(name + b"\r")
            t.expect(marker)
            t.send(b"q")
            t.expect(b"Describe the change")
        t.send(b"/check\r")
        t.expect(b"passed in a fresh copy")
        t.send(b"/undo\r")
        t.expect(b"Files restored")
        assert data.read_text() == "base"
        t.send(b"/clear\r")
        t.expect(b"Session cleared")
        t.send(b"edit\r")
        t.expect(b"After Accept")
        data.write_text("outside")
        t.send(b"\r")
        t.expect(b"folder changed")
        assert data.read_text() == "outside"
        t.send(b"\r/quit\r")
        t.restored()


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
    lifecycle()
    recovery()
    commands()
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
    print("Terminal sessions passed")
