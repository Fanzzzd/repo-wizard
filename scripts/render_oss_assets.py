# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow==11.3.0", "websocket-client==1.8.0"]
# ///
"""Run `uv run scripts/render_oss_assets.py` on macOS with Chrome and PingFang SC.

The desktop pixels come from the built sample (`pnpm web:build`). The terminal
cells come from `src-tauri/target/release/rw tui --demo --snapshot-json`. This
script never builds the binary and refuses a debug one.
"""

import base64
import hashlib
import html
import io
import json
import math
import os
import re
import selectors
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path

import websocket
from PIL import Image, ImageChops, ImageStat

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "docs/assets"
QA = Path(os.environ.get("RW_CAPTURE_DIR") or "/tmp/rw-v2-qa")
def find_chrome():
    if configured := os.environ.get("CHROME"):
        return configured
    mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    if os.path.isfile(mac):
        return mac
    for candidate in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
        if found := shutil.which(candidate):
            return found
    return mac


CHROME = find_chrome()
RW = ROOT / "src-tauri/target/release/rw"
# The recording the desktop sample reads. The binary must reproduce it.
STEPS = json.loads((ROOT / "samples/shop-app/demo_task.json").read_text())["steps"]
RUN = STEPS[-1]["run"]
SAMPLE = "/?demo=1&state={}&theme=paper&scheme={}"
PUBLIC = ("workspace", "diff", "tui", "banner", "social-preview", "social-preview-zh-square")
QA_VIEWS = (
    "draft-1200x800",
    "applied-1200x800",
    "passed-dark-1200x800",
    "passed-narrow-390x844",
    "diff-narrow-390x844",
)
BANNED = ("Compare", "Patch Arena", "Format", "Attach", "Turns", "Auto-verify", "Simulate", "Refine", "Done", "Round ")
CHIP = "Sample · nothing runs here"
PASSED = "The check passed in a fresh copy."
RECORDED = "Recorded shop-app run · in-memory replay."
# The banner and both cards name the category first, then the rule that makes it one:
# where the agent works, where the check runs, when the folder changes and what
# decides the verdict. Threads and worktrees stay out of the headline.
HERO = {
    "kind": "A new kind of coding harness.",
    "how": "Your agent edits a private copy of your folder. Your check runs in a second, "
    "fresh copy. Your folder changes only when you accept. The verdict comes only from "
    "what the check did.",
    "surfaces": "Desktop app · Terminal UI · CLI",
    "zh_kind": "一种新的编程 harness",
    "zh_how": "agent 在你目录的私有副本里改，检查在另一份全新的副本里跑。"
    "你点收下之前，目录不变。结论只看检查实际做了什么。",
}
# Layout rectangles in CSS px: x0, y0, x1, y1.
BANNER = {
    "hero": (56, 114, 424, 538),
    "desktop": (440, 36, 1131, 611),
    "terminal": (1122, 230, 1618, 624),
}
# On both cards the whole desktop window is visible. The windows overlap only
# along the frame, clear of the ladder, evidence and prompt.
SOCIAL = {
    "hero": (28, 0, 250, 320),
    "desktop": (260, 126, 474, 314),
    "terminal": (444, 2, 632, 136),
}
SQUARE = {
    "hero": (30, 28, 510, 228),
    "desktop": (20, 260, 302, 502),
    "terminal": (301, 380, 527, 534),
}
# The terminal in front must stay this far, in CSS px, from every desktop word and control.
CLEARANCE = 6
# A frame is rendered at 0.6 em per cell, the advance of IBM Plex Mono.
# The TUI needs 60 x 16 cells, so the cards shrink the cell and keep the grid.
TERMINALS = {
    "banner": {"size": "80x25", "font": 10, "line": 14, "pad": 8, "bar": 28},
    "tui": {"size": "100x28", "font": 14, "line": 20, "pad": 16, "bar": 0},
    "card": {"size": "60x16", "font": 6, "line": 8, "pad": 5, "bar": 16},
    "small": {"size": "60x16", "font": 5, "line": 7, "pad": 4, "bar": 14},
}
MONO = "'IBM Plex Mono',Menlo,monospace"
# Terminal emulators draw these to fill the cell. The font's own glyphs stop short of
# a 1.4 line height and would leave every vertical rule dashed.
BOX = {"│": "v", "─": "h", "╭": "tl", "╮": "tr", "╰": "bl", "╯": "br"}
TEXT = "#ecebf5"


def wait_for(probe, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if result := probe():
            return result
        time.sleep(0.05)
    raise TimeoutError(probe)


class Page:
    def __init__(self, socket):
        self.socket = socket
        self.serial = 0
        self.scheme("light")

    def scheme(self, value):
        self.call(
            "Emulation.setEmulatedMedia",
            features=[
                {"name": "prefers-reduced-motion", "value": "reduce"},
                {"name": "prefers-color-scheme", "value": value},
            ],
        )

    def call(self, method, **params):
        self.serial += 1
        self.socket.send(json.dumps({"method": method, "params": params, "id": self.serial}))
        while True:
            reply = json.loads(self.socket.recv())
            if reply.get("id") == self.serial:
                if "error" in reply:
                    raise RuntimeError(reply["error"])
                return reply["result"]

    def js(self, expression, *args):
        if args:
            expression = f"({expression})(...{json.dumps(args)})"
        result = self.call(
            "Runtime.evaluate", expression=expression, returnByValue=True, awaitPromise=True
        )
        if "exceptionDetails" in result:
            raise RuntimeError(result["exceptionDetails"])
        return result["result"].get("value")

    def open(self, url, width=1200, height=800):
        self.call(
            "Emulation.setDeviceMetricsOverride",
            width=width,
            height=height,
            deviceScaleFactor=2,
            mobile=False,
        )
        self.call("Page.navigate", url=url)
        wait_for(
            lambda: self.js(
                f"location.href === {json.dumps(url)} && document.readyState === 'complete'"
            )
        )
        assert self.js("""devicePixelRatio === 2 && visualViewport.scale === 1 &&
            matchMedia('(prefers-reduced-motion: reduce)').matches""")

    def click(self, label):
        locate = """label => {
            const b = [...document.querySelectorAll('button')].find(b =>
                !b.disabled && b.offsetWidth && (b.innerText.trim() === label ||
                b.querySelector('.rw-filename strong')?.textContent === label));
            if (!b) return;
            b.scrollIntoView({block:"nearest"});
            const {x, y, width, height} = b.getBoundingClientRect();
            return {x: x + width/2, y: y + height/2};
        }"""
        pos = wait_for(lambda: self.js(locate, label))
        self.call("Input.dispatchMouseEvent", type="mouseMoved", **pos)
        for event in ("mousePressed", "mouseReleased"):
            self.call("Input.dispatchMouseEvent", type=event, button="left", clickCount=1, **pos)

    def key(self, name, code):
        for event in ("keyDown", "keyUp"):
            self.call(
                "Input.dispatchKeyEvent", type=event, key=name, code=name, windowsVirtualKeyCode=code
            )

    def settle(self, selector, keys=()):
        """Wait until fonts, images and layout hold still for six frames."""
        self.call("Input.dispatchMouseEvent", type="mouseMoved", x=-10, y=-10)
        ready = """async (selector, keys) => {
            const all = s => [...document.querySelectorAll(s)];
            const visible = e => {
                const r = e.getBoundingClientRect();
                return r.width && r.height && r.bottom > 0 && r.top < innerHeight &&
                    r.left < innerWidth && r.right > 0 && e.checkVisibility({opacityProperty:true});
            };
            const rect = e => e.getBoundingClientRect().toJSON();
            const text = e => e.textContent.replaceAll('\u00a0', ' ').trim();
            const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
            const deadline = performance.now() + 15000;
            let prev, frames = 0, state;
            while (performance.now() < deadline) {
                await frame();
                await document.fonts.ready;
                const lines = all('.rw-code .view-line').filter(visible);
                const changed = all('.line-insert,.line-delete').filter(visible);
                const toasts = all("[class*='group/toasts']").filter(e => e.innerText.trim()).length;
                const syntax = new Set(lines.flatMap(line => [...line.querySelectorAll('span[class^=mtk]')]
                    .map(token => getComputedStyle(token).color)));
                const scrollbars = all('.monaco-editor .scrollbar.visible').filter(visible);
                const ready = !scrollbars.length && [...document.images].every(i => i.complete && i.naturalWidth) &&
                    (!lines.length || (syntax.size >= 3 &&
                    document.fonts.check('14px "IBM Plex Mono"') &&
                    document.fonts.check('600 13px "IBM Plex Sans"')));
                const elements = all(selector).filter(visible);
                state = {selector, toasts, scrollbars:scrollbars.map(rect), changed:changed.map(rect),
                    elements:elements.map(rect), lines:lines.map(text)};
                if (!ready || !elements.length || toasts || (keys.length && (!changed.length ||
                        !keys.every(k => state.lines.includes(k))))) {
                    frames = 0;
                    continue;
                }
                const next = JSON.stringify([state, lines.map(rect),
                    all('.rw-top,.rw-threads,.rw-task-sheet,.rw-card,.rw-center,.rw-change-row,.rw-source,.rw-path,.rw-code,.insert-sign,.delete-sign,.window,.screen').map(rect)]);
                frames = next === prev ? frames + 1 : 0;
                if (frames >= 6) return state;
                prev = next;
            }
            throw Error(JSON.stringify(state));
        }"""
        return self.js(ready, selector, keys)

    def sample_facts(self):
        """What the sample says about itself, read from the live DOM."""
        return self.js("""(() => {
            const sheet = document.querySelector('.rw-task-sheet');
            const card = document.querySelector('.rw-card');
            const words = el => { const copy = el.cloneNode(true);
                copy.querySelectorAll('kbd').forEach(k => k.remove());
                return copy.textContent.trim().replace(/\\s+/g, ' '); };
            return {
                text: document.body.innerText.replaceAll('\\n', ' '),
                state: sheet?.dataset.state ?? null,
                verdict: card?.dataset.verdict ?? null,
                tone: card?.dataset.tone ?? null,
                title: document.querySelector('.rw-card-title h2')?.innerText ?? null,
                chip: [...document.querySelectorAll('.rw-sample')].filter(e => e.offsetWidth)
                    .map(e => e.innerText.trim()),
                primary: [...document.querySelectorAll('[data-primary]')].filter(b => b.offsetWidth)
                    .map(words),
                logs: document.querySelectorAll('[role=log]').length,
                xterm: document.querySelectorAll('.xterm').length +
                    performance.getEntriesByType('resource').filter(r => /xterm/i.test(r.name)).length,
                scroll: [document.scrollingElement.scrollWidth, document.scrollingElement.scrollHeight],
                viewport: [innerWidth, innerHeight],
            };
        })()""")

    def assert_sample(self, state=None, verdict=None):
        """The sample says nothing runs here, shows one primary action and never loads the terminal."""
        facts = self.sample_facts()
        assert facts["chip"] == [CHIP], facts["chip"]
        for word in BANNED:
            assert word not in facts["text"], word
        assert facts["logs"] == 0 and facts["xterm"] == 0, facts
        assert facts["scroll"][0] <= facts["viewport"][0], facts
        assert len(facts["primary"]) == 1, facts["primary"]
        assert facts["state"] == state, facts["state"]
        assert facts["verdict"] == verdict, facts["verdict"]
        # Green is for a check that passed in a fresh copy, and for that change once applied.
        assert (facts["tone"] == "success") == (verdict in ("passed", "applied")), facts["tone"]
        return facts

    def capture(self):
        data = self.call("Page.captureScreenshot", format="png", fromSurface=True)
        image = Image.open(io.BytesIO(base64.b64decode(data["data"]))).convert("RGB")
        assert list(image.size) == self.js("[innerWidth*2,innerHeight*2]")
        return image


ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
PREVIEW_URL = re.compile(r"http://127\.0\.0\.1:\d+")


def plain_env():
    """The environment for a tool whose output is read here: no colour codes in it."""
    # Vite colours piped output whenever CI is set, and writes the codes inside
    # the address it announces.
    env = {**os.environ, "NO_COLOR": "1"}
    env.pop("FORCE_COLOR", None)
    return env


def preview_url(server, timeout=15):
    """The address Vite announces on stdout, read within `timeout` seconds in all."""
    # The wait covers the whole search, not only the first byte: a line that
    # never comes ends the run with what was printed instead of holding it.
    deadline = time.monotonic() + timeout
    pipe = server.stdout.fileno()
    seen = b""

    def printed():
        # A tool may colour its output whatever the environment asks for.
        return ANSI.sub("", seen.decode(errors="replace"))

    with selectors.DefaultSelector() as ready:
        ready.register(pipe, selectors.EVENT_READ)
        while (left := deadline - time.monotonic()) > 0 and ready.select(timeout=left):
            chunk = os.read(pipe, 4096)
            if not chunk:
                raise RuntimeError(
                    "Vite preview closed its output before announcing an address. It printed:\n"
                    + (printed() or "(nothing)")
                )
            seen += chunk
            # Only whole lines are searched, so a port is never read half written.
            whole = printed().rpartition("\n")[0]
            if found := PREVIEW_URL.search(whole):
                return found[0]
    raise TimeoutError(
        f"Vite preview announced no address within {timeout} s. It printed:\n"
        + (printed() or "(nothing)")
    )


def stop(process):
    """End a process, and do not wait on one that ignores the request."""
    process.terminate()
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()


@contextmanager
def browser(work):
    # Vite announces its actual port. Use a disposable profile and CDP port, too.
    with ExitStack() as running:

        def start(command, **options):
            # Each process is ended on the way out, however far the setup got.
            process = running.enter_context(subprocess.Popen(command, **options))
            running.callback(stop, process)
            return process

        server = start(
            [ROOT / "node_modules/.bin/vite", "preview", "--host", "127.0.0.1", "--port", "0"],
            cwd=ROOT,
            env=plain_env(),
            stdout=subprocess.PIPE,
        )
        chrome_args = [
            CHROME,
            "--headless=new",
            "--force-color-profile=srgb",
            "--no-first-run",
            "--disable-background-networking",
            "--disable-component-update",
            "--remote-debugging-port=0",
            f"--user-data-dir={work / 'profile'}",
        ]
        if sys.platform.startswith("linux"):
            chrome_args.extend(["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"])
        chrome_args.append("about:blank")
        start(
            chrome_args,
            stderr=subprocess.DEVNULL,
        )
        url = preview_url(server)
        port_file = work / "profile/DevToolsActivePort"
        wait_for(port_file.exists)
        port = port_file.read_text().splitlines()[0]
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=15) as response:
            tab = next(t for t in json.load(response) if t["type"] == "page")
        with closing(
            websocket.create_connection(
                tab["webSocketDebuggerUrl"], suppress_origin=True, timeout=30
            )
        ) as ws:
            yield Page(ws), url


# The binary: provenance (gate 5) and one honest frame per size (gate 4).


def provenance():
    binary = RW.resolve()
    assert binary.is_file(), f"Build the release binary first: {RW}"
    assert binary.parent.name == "release" and "debug" not in binary.parts, binary
    assert not (ROOT / "src-tauri/target/debug").exists(), "A debug build directory exists"
    # A frame from a binary older than its sources may show behaviour the code no longer has.
    crate = ROOT / "src-tauri"
    sources = [crate / "Cargo.toml", crate / "Cargo.lock", *(crate / "src").rglob("*.rs")]
    newest = max(sources, key=lambda path: path.stat().st_mtime)
    built = binary.stat().st_mtime
    assert built >= newest.stat().st_mtime, (
        f"{RW.relative_to(ROOT)} is older than {newest.relative_to(ROOT)}. Rebuild it with "
        "`cargo build --manifest-path src-tauri/Cargo.toml --locked --release "
        "--no-default-features --bin rw`. If cargo has nothing to rebuild, the newer file "
        "is not part of `rw`: run `touch src-tauri/src/bin/rw.rs` and build again."
    )
    version = subprocess.run([binary, "--version"], capture_output=True, text=True, check=True)
    return {
        "binary": str(binary.relative_to(ROOT)),
        "sha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "version": version.stdout.strip(),
        "bytes": binary.stat().st_size,
        "built": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(built)),
        "newest_source": str(newest.relative_to(ROOT)),
        "sources_checked": len(sources),
    }


def snapshot(size):
    """Replay all three instructions and run each check."""
    cols, rows = map(int, size.split("x"))
    command = ["tui", "--demo", "--color", "truecolor", "--snapshot-json", size, "--until", "steps3"]
    env = {k: v for k, v in os.environ.items() if k != "NO_COLOR"}
    out = subprocess.run(
        [RW.resolve(), *command], capture_output=True, text=True, timeout=300, env=env
    )
    assert out.returncode == 0, (out.returncode, out.stderr[-600:])
    snap = json.loads(out.stdout)
    assert snap["schema"] == "rw.tui.snapshot/1" and snap["screen"] == "steps3", snap["schema"]
    assert snap["color"] == "truecolor", snap["color"]
    assert snap["size"] == {"cols": cols, "rows": rows} and len(snap["text"]) == rows
    assert snap["sample"] is True and snap["run"] == RUN, snap["run"]
    for row, line in zip(snap["rows"], snap["text"], strict=True):
        assert "".join(run["text"] for run in row["runs"]) == line and len(line) == cols
    frame = "\n".join(snap["text"])
    check = snap["run"]["check"]
    # Honesty: a frame may say the check passed only when the check ran and exited 0.
    assert check["executed"] is True and check["exit_code"] == 0, check
    assert PASSED in " ".join(frame.split()) and "SAMPLE" in frame, frame
    assert [s["run"] for s in snap["steps"]] == [s["run"] for s in STEPS]
    assert [s["ask"] for s in snap["steps"]] == [s["ask"] for s in STEPS]
    assert [s["run"]["tests_run"] for s in snap["steps"]] == [5, 7, 9]
    assert all(s["run"]["check"]["executed"] and s["run"]["check"]["exit_code"] == 0 for s in snap["steps"])
    assert not re.search(r"/(Users|home|private|tmp|var)/", out.stdout), "A path leaked"
    return snap


def font_css():
    """IBM Plex Mono from the app's own dependency, inlined for file:// pages."""
    base = ROOT / "node_modules/@fontsource/ibm-plex-mono"
    rules = []
    for weight in (400, 500, 600):
        sheet = (base / f"{weight}.css").read_text()
        for subset in ("latin", "symbols2"):
            name = f"ibm-plex-mono-{subset}-{weight}-normal"
            block = re.search(rf"/\* {name} \*/\s*@font-face \{{(.*?)\}}", sheet, re.S)[1]
            span = re.search(r"unicode-range:\s*([^;]+);", block)[1]
            data = base64.b64encode((base / f"files/{name}.woff2").read_bytes()).decode()
            rules.append(
                f'@font-face{{font-family:"IBM Plex Mono";font-weight:{weight};'
                f'src:url(data:font/woff2;base64,{data}) format("woff2");unicode-range:{span}}}'
            )
    return "".join(rules)


def measure_glyphs(page, work, snaps):
    """Gate 3: every glyph in a frame advances one cell, like `0`."""
    chars = sorted({ch for snap in snaps.values() for line in snap["text"] for ch in line} - {" "})
    sizes = sorted({spec["font"] for spec in TERMINALS.values()})
    path = work / "glyphs.html"
    path.write_text(f'<!doctype html><meta charset="utf-8"><style>{font_css()}</style><body>')
    page.open(path.as_uri(), 400, 300)
    advances = page.js(
        """async (chars, sizes, family) => {
        const out = {};
        const probe = document.body.appendChild(document.createElement('span'));
        probe.style.cssText = 'position:absolute;white-space:pre;font-family:' + family;
        for (const size of sizes) for (const weight of [400, 600]) {
            await document.fonts.load(`${weight} ${size}px "IBM Plex Mono"`, chars.join(''));
            probe.style.fontSize = size + 'px';
            probe.style.fontWeight = weight;
            const advance = c => { probe.textContent = c.repeat(64);
                return probe.getBoundingClientRect().width / 64; };
            out[size + '/' + weight] = Object.fromEntries(['0', ...chars].map(c => [c, advance(c)]));
        }
        return out;
    }""",
        chars,
        sizes,
        MONO,
    )
    wide, fallback = [], set()
    for key, table in advances.items():
        zero = table["0"]
        assert abs(zero - float(key.split("/")[0]) * 0.6) < 0.01, (key, zero)
        for ch, advance in table.items():
            if abs(advance - zero) > zero * 0.01:
                wide.append((key, ch, f"U+{ord(ch):04X}", round(advance, 3), round(zero, 3)))
            elif abs(advance - zero) > 0.0005:
                fallback.add(ch)
    assert not wide, f"Glyphs that do not fit one cell: {wide}"
    print("Glyph advances checked", len(chars), "fallback to Menlo:", "".join(sorted(fallback)))
    return advances, sorted(fallback)


def terminal(snap, spec, advances, rect=None, small=False):
    """The frame as text in fixed cells. Colours and weights come from the JSON runs."""
    cols, rows = snap["size"]["cols"], snap["size"]["rows"]
    font, line, pad, bar = spec["font"], spec["line"], spec["pad"], spec["bar"]
    cell = font * 0.6
    width, height = cols * cell + 2 * pad, rows * line + 2 * pad + bar

    def segments(run, weight):
        """Split a run into plain text, rules and fallback glyphs, each with its column."""
        table = advances[f"{font:g}/{weight}"]
        for match in re.finditer(r"─+|.", run["text"]):
            part, x = match[0], run["x"] + match.start()
            if part[0] in BOX:
                yield x, part, "b " + BOX[part[0]]
            elif part != " " and abs(table[part] - table["0"]) > 0.0005:
                yield x, part, "g"
            else:
                yield x, part, ""

    lines = []
    for row in snap["rows"]:
        spans = []
        for run in row["runs"]:
            fg, bg = run["fg"] or TEXT, run["bg"]
            if run["reverse"]:
                fg, bg = bg or snap["background"], fg
            weight = 600 if run["bold"] else 400
            style = f"color:{fg};font-weight:{weight}"
            style += f";background:{bg}" if bg else ""
            style += ";opacity:.62" if run["dim"] else ""
            style += ";text-decoration:underline" if run["underline"] else ""
            # Neighbouring plain characters share one span. Every span sits at its own
            # column, so no row can drift against another.
            merged = []
            for x, part, kind in segments(run, weight):
                if merged and not kind and not merged[-1][2]:
                    merged[-1][1] += part
                else:
                    merged.append([x, part, kind])
            spans += [
                f'<span class="{kind}" style="left:calc(var(--cell)*{x});'
                f'width:calc(var(--cell)*{len(part)});{style}">{html.escape(part)}</span>'
                for x, part, kind in merged
            ]
        lines.append(f'<div class="trow">{"".join(spans)}</div>')
    # Headless Chrome snaps boxes to whole CSS px. A 1 px rule that starts on a whole px
    # paints the same pixels as the corner it meets.
    rule, middle, arc = 1, (line - 1) // 2, cell * 0.55
    spacing = cell - advances[f"{font:g}/400"]["0"]
    screen = (
        f'<div class="screen" data-cols="{cols}" data-cell="{cell:.4f}" data-line="{line}" '
        f'style="--cell:{cell:.4f}px;--line:{line}px;--rule:{rule}px;--my:{middle}px;'
        f"--ey:{middle + rule}px;--arc:{arc:.3f}px;"
        f"width:{width:g}px;"
        f"padding:{pad}px;"
        f"font:{font}px/{line}px {MONO};letter-spacing:{spacing:.4f}px;"
        f'background:{snap["background"]};color:{TEXT}">{"".join(lines)}</div>'
    )
    if rect is None:
        return screen, (width, height)
    x0, y0, x1, y1 = rect
    assert (round(width, 3), round(height, 3)) == (x1 - x0, y1 - y0), (width, height, rect)
    return (
        f'<div class="window term{" s" if small else ""}" '
        f'style="left:{x0}px;top:{y0}px;width:{x1 - x0}px;height:{y1 - y0}px">'
        f'<div class="titlebar" style="height:{bar}px"><i></i><i></i><i></i>'
        f"<strong>rw tui</strong></div>{screen}</div>"
    )


def check_terminal(page, snap, spec):
    """Gate 2: the rendered rows are the JSON rows, on the JSON grid."""
    cols, cell = snap["size"]["cols"], spec["font"] * 0.6
    rows = page.js("""[...document.querySelectorAll('.screen .trow')].map(row => {
        const box = row.getBoundingClientRect(), range = document.createRange();
        return {text: row.textContent, width: box.width, height: box.height, left: box.left,
            spans: [...row.children].map(span => {
                const own = span.getBoundingClientRect();
                range.selectNodeContents(span);
                return [span.textContent.length, own.left - box.left, own.width,
                    range.getBoundingClientRect().width, span.className];
            })};
    })""")
    assert [row["text"] for row in rows] == snap["text"], "Rendered rows differ from the snapshot"
    for y, row in enumerate(rows):
        assert abs(row["width"] - cols * cell) <= 0.5, (y, row["width"], cols * cell)
        assert abs(row["height"] - spec["line"]) <= 0.01 and row["left"] == rows[0]["left"], (y, row)
        column = 0
        for length, left, width, ink, kind in row["spans"]:
            # Each span starts on its column and is as wide as its cells.
            assert abs(left - column * cell) <= 0.05 and abs(width - length * cell) <= 0.05, (y, column)
            if not kind:
                # Plain text must fill its cells by its own advance, not by the box around it.
                assert abs(ink - length * cell) <= 0.5, (y, column, ink, length * cell)
            elif kind == "g":
                assert ink <= cell * 1.01, (y, column, ink)
            column += length
        assert column == cols, (y, column)
    size = page.js("parseFloat(getComputedStyle(document.querySelector('.screen')).fontSize)")
    assert size == spec["font"], size
    return len(rows)


# The desktop sample: captures, the facts they show and where the kept parts sit.


def open_sample(page, base, state, width=1200, height=800, scheme="light"):
    page.scheme(scheme)
    page.open(base + SAMPLE.format(state, scheme), width, height)
    if state == "diff":
        diff, keys = ".rw-review .monaco-diff-editor", ["export function cartTotal(items) {"]
        page.settle(diff, keys)
        wait_for(lambda: page.js(REMOVED_LINES_COLOURED))
        # Release the focus ring before a static frame.
        page.js("document.activeElement.blur()")
        page.settle(diff, keys)
    else:
        page.settle(".rw-task-sheet")
        page.js("document.activeElement.blur()")


# True when every removed line that holds more than one word has more than one colour.
REMOVED_LINES_COLOURED = """document.querySelector('.rw-code .view-zones .view-line') !== null &&
    [...document.querySelectorAll('.rw-code .view-zones .view-line')]
    .every(line => !/\\w\\W+\\w/.test(line.textContent) ||
        new Set([...line.querySelectorAll('span span')].map(s => getComputedStyle(s).color)).size > 1)"""


def passed_facts(page):
    """The result card must show exactly what the recording says, and that it is one."""
    facts = page.assert_sample("Result", "passed")
    assert RUN["verdict_id"] == "passed" and facts["title"] == PASSED, facts["title"]
    assert facts["primary"] == ["Accept 4 files"], facts["primary"]
    check = RUN["check"]
    delta = STEPS[-1]["delta"]
    assert len(delta) == 2
    for fact in (
        RECORDED,
        *[s["ask"] for s in STEPS],
        f"In your folder · {RUN['files_changed']} files pending",
        f"{RUN['files_changed']} files · +{RUN['added']} -{RUN['removed']}",
        f"this step {len(delta)} files · +{sum(f['added'] for f in delta)} -{sum(f['removed'] for f in delta)}",
        f"{check['command']} · {RUN['tests_run']} tests · exit {check['exit_code']}",
        f"{RUN['turns']} of {RUN['max_turns']}",
        "steps 1 3", "steps 1 2", "step 2", "step 3", "Back one",
    ):
        # Flex items join without spaces in innerText, so compare without whitespace.
        assert re.sub(r"\s+", "", fact) in re.sub(r"\s+", "", facts["text"]), fact
    return facts


def sample_views(page, base, work):
    open_sample(page, base, "steps3")
    passed_facts(page)
    page.capture().save(work / "workspace-raw.png")

    open_sample(page, base, "diff")
    facts = page.assert_sample()
    head = f"Changed {RUN['files_changed']} files +{RUN['added']} -{RUN['removed']}"
    assert head in facts["text"] and "Back to task" in facts["text"], facts["text"][:300]
    assert "Sample · recorded: " + PASSED in facts["text"], facts["text"][-300:]
    assert "This step" in facts["text"] and "Whole change" in facts["text"]
    assert facts["primary"] == ["Accept 4 files"] and "Accept only this file" in facts["text"]
    page.capture().save(work / "diff-raw.png")

    # The window both cards and the banner show. Rects are kept for the overlap gate.
    open_sample(page, base, "steps3", 960, 760)
    passed_facts(page)
    kept = page.js("""(() => {
        const box = el => { const r = el.getBoundingClientRect();
            return [[r.left, r.top, r.right, r.bottom]]; };
        // Ink only: the rects of each text node, never the block boxes around them.
        // A closed disclosure keeps its text laid out but unpainted, so skip it.
        const text = el => { const out = [], range = document.createRange();
            const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            for (let node; (node = walk.nextNode());) {
                if (!node.parentElement.checkVisibility()) continue;
                range.selectNodeContents(node);
                out.push(...[...range.getClientRects()].filter(r => r.width && r.height)
                    .map(r => [r.left, r.top, r.right, r.bottom])); }
            return out; };
        const all = (selector, measure) => [...document.querySelectorAll(selector)].flatMap(measure);
        const size = selector => parseFloat(getComputedStyle(document.querySelector(selector)).fontSize);
        // What a reader can see: inside the window and larger than a hidden label.
        const shown = r => r[2] - r[0] > 2 && r[3] - r[1] > 2 &&
            r[0] < innerWidth && r[1] < innerHeight && r[2] > 0 && r[3] > 0;
        return {
            rects: {
                goal: all('.rw-ladder-wide .rw-ask', text),
                boundary: all('.rw-ladder-wide .rw-folder', text),
                prompt: all('.rw-prompt-dock textarea', box),
                requested: all('.rw-requests p', text),
                receipt: all('.rw-evidence-line', text),
                title: [...all('.rw-card-title h2', text), ...all('.rw-card-icon', box)],
                facts: all('.rw-stats, .rw-file-row', text),
                note: all('.rw-card', text),
                buttons: all('.rw-prompt-dock button,.rw-step-row button', box).filter(shown),
                // Everything else in the window: top bar, thread list, task heading.
                words: all('body', text).filter(shown),
                controls: [...document.querySelectorAll('button, a, summary, svg')]
                    .filter(e => e.checkVisibility()).flatMap(box).filter(shown),
            },
            card: box(document.querySelector('.rw-center'))[0],
            fonts: {goal: size('.rw-ladder-wide .rw-ask'), title: size('.rw-card-title h2'),
                facts: size('.rw-evidence-line')},
        };
    })()""")
    assert all(kept["rects"].values()), kept["rects"]
    page.capture().save(work / "desktop-raw.png")
    return kept


def walkthrough(page, base):
    """Click through the sample once. Every step must say that nothing ran or was written."""
    verdict = "document.querySelector('.rw-card')?.dataset.verdict"
    open_sample(page, base, "steps3")
    page.click("Accept 4 files")
    wait_for(lambda: page.js(verdict) == "applied")
    page.settle(".rw-task-sheet")
    applied = page.assert_sample("Result", "applied")
    files = RUN["files_changed"]
    assert applied["title"] == f"Applied {files} files. Undo is available.", applied["title"]
    assert applied["primary"] == ["View written files"] and RECORDED in applied["text"], applied["primary"]
    page.click("Undo write")
    wait_for(lambda: page.js("!!document.querySelector('.rw-confirmation')"))
    page.js("document.querySelector('.rw-confirmation button:last-child').click()")
    wait_for(lambda: page.js("document.querySelector('.rw-task-sheet')?.dataset.state") == "Draft")
    page.settle(".rw-task-sheet")
    page.assert_sample("Draft")
    open_sample(page, base, "steps3")
    page.click("View diff")
    page.settle(".rw-review .monaco-diff-editor", ["export function cartTotal(items) {"])
    page.assert_sample()
    page.key("Escape", 27)
    wait_for(lambda: page.js(verdict) == "passed")
    assert page.assert_sample("Result", "passed")["xterm"] == 0
    print("Sample walkthrough passed: Accept -> applied -> Undo -> draft, View diff -> Esc -> passed")


def qa_views(page, base):
    for name, state, width, height, scheme, sheet, verdict in (
        ("draft-1200x800", "draft", 1200, 800, "light", "Draft", None),
        ("applied-1200x800", "applied_continue", 1200, 800, "light", "Result", "applied"),
        ("passed-dark-1200x800", "steps3", 1200, 800, "dark", "Result", "passed"),
        ("passed-narrow-390x844", "steps3", 390, 844, "light", "Result", "passed"),
        ("diff-narrow-390x844", "diff", 390, 844, "light", None, None),
    ):
        open_sample(page, base, state, width, height, scheme)
        page.assert_sample(sheet, verdict)
        page.capture().save(QA / f"{name}.png")
    page.scheme("light")


def check_chart(page):
    chart = ASSETS / "benchmark-v13.svg"
    assert chart.stat().st_size <= 35 * 1024
    page.open(chart.as_uri(), 1040, 760)
    page.settle("svg text")
    assert page.js("""document.documentElement.matches('svg[role=img][aria-labelledby="title desc"]')
        && document.documentElement.getAttribute('viewBox') === '0 0 1040 760'""")
    labels = page.js("""[...document.querySelectorAll('text')].map(e =>
        ({...e.getBoundingClientRect().toJSON(), text:e.textContent}))""")
    for i, a in enumerate(labels):
        assert 0 <= a["left"] < a["right"] <= 1040 and 0 <= a["top"] < a["bottom"] <= 760, a
        for b in labels[:i]:
            assert (
                a["left"] >= b["right"]
                or b["left"] >= a["right"]
                or a["top"] >= b["bottom"]
                or b["top"] >= a["bottom"]
            ), (a, b)
    print("Benchmark labels checked", len(labels))


# Each window shows unedited product output: a Chrome capture of the built sample,
# or the cells of a frame from the binary. The chrome, backdrop and type around
# them are presentation. The backdrop is two gradient layers and nothing else.
STYLE = """
*{box-sizing:border-box}
html,body{margin:0}
body{position:relative;overflow:hidden;color:white;font-family:system-ui,"PingFang SC",sans-serif;
 background:radial-gradient(ellipse at 70% 6%,#c57cff 0%,transparent 62%),
 linear-gradient(145deg,#5726aa 0%,#4b27a2 48%,#7137d0 100%)}
body.plain{background:#111018}
.window{position:absolute;border-radius:12px;overflow:hidden;background:#fff;
 box-shadow:0 24px 56px -12px rgba(24,6,48,.5),0 0 0 1px rgba(255,255,255,.26)}
.window>img{width:100%;display:block}
.titlebar{position:relative;height:28px;display:flex;align-items:center;gap:7px;padding-left:13px;
 background:linear-gradient(#fcfbff,#f6f4fa);border-bottom:1px solid #dfddeb}
.titlebar i{flex:none;width:12px;height:12px;border-radius:50%;background:#ff5f57}
.titlebar i+i{background:#ffbd2e}.titlebar i+i+i{background:#28c840}
.titlebar strong{position:absolute;left:50%;transform:translateX(-50%);font-size:12px;
 color:#474153;font-weight:550;white-space:nowrap}
.term{background:#111018}
.term .titlebar{background:#1b1926;border-bottom:1px solid #2b283b}
.term .titlebar strong{color:#b7b4cc;font:500 12px/1 "IBM Plex Mono",Menlo,monospace}
.s.window{border-radius:8px}
.s .titlebar{height:18px;gap:4px;padding-left:8px}
.s .titlebar i{width:7px;height:7px}
.s .titlebar strong{font-size:9px}
.screen{white-space:pre;font-variant-ligatures:none;font-kerning:none}
.trow{position:relative;height:var(--line);overflow:hidden}
.trow span{position:absolute;top:0;height:var(--line)}
.trow .g{letter-spacing:0;text-align:center}
.trow .b{overflow:hidden;-webkit-text-fill-color:transparent;--m:calc(50% - var(--rule)/2);--e:calc(50% + var(--rule)/2)}
.trow .b::before{content:"";position:absolute;box-sizing:border-box;border:0 solid currentColor}
.trow .v::before{left:var(--m);width:var(--rule);top:0;bottom:0;background:currentColor}
.trow .h::before{top:var(--my);height:var(--rule);left:0;right:0;background:currentColor}
.trow .tl::before{left:var(--m);top:var(--my);right:0;bottom:0;border-left-width:var(--rule);
 border-top-width:var(--rule);border-top-left-radius:var(--arc)}
.trow .tr::before{left:0;width:var(--e);top:var(--my);bottom:0;border-right-width:var(--rule);
 border-top-width:var(--rule);border-top-right-radius:var(--arc)}
.trow .bl::before{left:var(--m);top:0;right:0;height:var(--ey);border-left-width:var(--rule);
 border-bottom-width:var(--rule);border-bottom-left-radius:var(--arc)}
.trow .br::before{left:0;top:0;width:var(--e);height:var(--ey);border-right-width:var(--rule);
 border-bottom-width:var(--rule);border-bottom-right-radius:var(--arc)}
h1,p{margin:0}
.hero{position:absolute;top:0;height:100%}
.hero>*{position:absolute;left:0}
.hero h1{font-weight:680;white-space:nowrap}
.hero .kind{font-weight:620;text-wrap:balance}
.hero .how{font-weight:450;color:#ffffffe0;text-wrap:balance}
.hero .surfaces{font-weight:500;font-family:"IBM Plex Mono",Menlo,"PingFang SC",monospace;
 color:#ffffffcc;white-space:nowrap}
.wand{display:block;overflow:visible}
.banner .hero{left:56px;width:368px}
.banner .wand{top:118px;width:94px;height:94px}
.banner h1{top:230px;font-size:62px;line-height:68px;letter-spacing:-1.5px}
.banner .kind{top:314px;width:368px;font-size:30px;line-height:35px;letter-spacing:-.6px}
.banner .how{top:404px;width:368px;font-size:16px;line-height:24px;color:#f2ecff}
.banner .surfaces{top:518px;font-size:13px;line-height:18px;color:#e1d6ff}
.social .hero{left:28px;width:222px}
.social .wand{top:50px;width:48px;height:48px}
.social h1{top:110px;font-size:32px;line-height:36px;letter-spacing:-.9px}
.social .kind{top:156px;width:222px;font-size:16px;line-height:21px;letter-spacing:-.3px}
.social .how{top:208px;width:222px;font-size:12px;line-height:16px}
.square .hero{left:30px;width:480px}
.square .wand{top:28px;width:48px;height:48px}
.square h1{top:84px;font-size:40px;line-height:46px;letter-spacing:-1.1px}
.square .kind{top:138px;font-size:24px;line-height:32px;letter-spacing:-.3px;white-space:nowrap}
.square .how{top:180px;width:480px;font-size:15px;line-height:23px}
"""


def framed_capture(page, work):
    """Reject stale or tiled compositor frames before publishing a screenshot."""
    shots = page.js("""[...document.querySelectorAll('.window img')].map(img => {
        const r = img.getBoundingClientRect();
        return [img.dataset.original, Number(img.dataset.clear),
            ...[r.x, r.y, r.width, r.height].map(n => Math.round(n * devicePixelRatio))];
    })""")

    # Ignore minor compositor differences around antialiased text.
    def reduced(im):
        return im.resize((180, 100), Image.Resampling.BOX)

    for _ in range(3):
        image, fresh = page.capture(), True
        for src, clear, left, top, width, height in shots:
            with Image.open(work / src) as original:
                expected = original.resize((width, height), Image.Resampling.LANCZOS)
            # Compare the part no other window covers, away from the rounded corners.
            region = (
                24,
                24,
                min(width, round(clear * 2), image.width - left) - 24,
                min(height, image.height - top) - 24,
            )
            actual = image.crop((left, top, left + width, top + height)).crop(region)
            diff = ImageChops.difference(reduced(actual), reduced(expected.crop(region)))
            fresh = fresh and max(ImageStat.Stat(diff).rms) < 5
        if fresh:
            return image
        page.js(
            "new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))"
        )
    raise AssertionError("A rendered window does not match its capture")


def intersects(a, b):
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def gap(a, b):
    """The distance between two rectangles that do not intersect."""
    return math.hypot(max(a[0] - b[2], b[0] - a[2], 0), max(a[1] - b[3], b[1] - a[3], 0))


def check_overlap(page, kept, layout, label):
    """Gate 1 on the laid-out page: the terminal in front covers only empty desktop space."""
    desktop, term = layout["desktop"], layout["terminal"]
    measured = page.js("""(() => {
        const rect = e => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; };
        return {
            desktop: rect(document.querySelector('.window:not(.term)')),
            image: rect(document.querySelector('.window img')),
            terminal: rect(document.querySelector('.window.term')),
            page: [innerWidth, innerHeight],
        };
    })()""")
    assert measured["desktop"] == list(desktop) and measured["terminal"] == list(term), (label, measured)
    left, top = measured["image"][:2]
    scale = (measured["image"][2] - left) / 960
    width, height = measured["page"]

    def placed(rect):
        return (left + rect[0] * scale, top + rect[1] * scale, left + rect[2] * scale, top + rect[3] * scale)

    nearest = (float("inf"), "")
    for name, rects in kept["rects"].items():
        for rect in rects:
            box = placed(rect)
            assert not intersects(box, term), f"{label}: the terminal covers the {name}: {box}"
            # Neither the window frame nor the edge of the image may cut a word.
            assert desktop[0] <= box[0] and box[2] <= desktop[2], (label, name, box)
            assert max(desktop[1], 0) <= box[1] and box[3] <= min(desktop[3], height), (label, name, box)
            assert 0 <= box[0] and box[2] <= width, (label, name, box)
            nearest = min(nearest, (gap(box, term), name))
    assert nearest[0] >= CLEARANCE, f"{label}: the terminal crowds the {nearest[1]}: {nearest[0]:.1f} px"
    # The two windows still read as a stack.
    assert intersects(desktop, term), (label, desktop, term)
    count = sum(len(rects) for rects in kept["rects"].values())
    assert count >= 135, (label, count)
    print(f"{label} overlap gate passed: {count} rects, scale {scale:.4f}, nearest {nearest[1]} at {nearest[0]:.1f} px")
    return scale, placed(kept["card"])


def check_banner(page, kept):
    """Gates 1, 6 and 8, measured on the laid-out banner."""
    scale, card = check_overlap(page, kept, BANNER, "banner")
    assert abs(scale - 0.72) < 0.001, scale
    assert intersects(card, BANNER["terminal"]), "The overlap is meant to fall on the desktop gutter"
    measured = page.js("""(() => {
        const rect = e => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; };
        const text = e => { const range = document.createRange(); range.selectNodeContents(e);
            return rect(range); };
        const h1 = document.querySelector('.hero h1');
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.font = getComputedStyle(h1).font;
        return {
            hero: [...document.querySelectorAll('.hero h1, .hero p')].map(text),
            wand: rect(document.querySelector('.hero .wand')),
            h1: parseFloat(getComputedStyle(h1).fontSize),
            cap: ctx.measureText('R').actualBoundingBoxAscent,
            term: parseFloat(getComputedStyle(document.querySelector('.screen')).fontSize),
        };
    })()""")

    # Gate 6: text sizes in device px at the published 2x density.
    sizes = {
        "h1": measured["h1"] * 2,
        "terminal": measured["term"] * 2,
        "goal": kept["fonts"]["goal"] * scale * 2,
        "card title": kept["fonts"]["title"] * scale * 2,
    }
    assert sizes["h1"] >= 100 and min(sizes["terminal"], sizes["goal"], sizes["card title"]) >= 20, sizes
    sizes["card facts (not gated)"] = kept["fonts"]["facts"] * scale * 2

    # Gate 8: the hero stays in its column.
    x0, y0, x1, y1 = BANNER["hero"]
    for box in [*measured["hero"], measured["wand"]]:
        assert x0 <= box[0] and box[2] <= x1 and y0 <= box[1] and box[3] <= y1, (box, BANNER["hero"])
    print("Banner gates passed", {k: round(v, 1) for k, v in sizes.items()})
    return measured["cap"]


def check_thumbnail(image, cap):
    """Gate 7: at 320 px the name and both window shapes still read."""
    scale = 320 / 1632
    assert cap * scale >= 8, cap * scale
    thumb = image.resize((320, round(image.height * 320 / image.width)), Image.Resampling.LANCZOS)
    gray = thumb.convert("L")

    def mean(x0, y0, x1, y1):
        return ImageStat.Stat(gray.crop(tuple(round(v) for v in (x0, y0, x1, y1)))).mean[0]

    def edges(rect, spans):
        x0, y0, x1, y1 = (v * scale for v in rect)
        (top0, top1), (bottom0, bottom1), (left0, left1), (right0, right1) = (
            tuple(v * scale for v in span) for span in spans
        )
        return {
            "top": abs(mean(top0, y0 + 1, top1, y0 + 3) - mean(top0, y0 - 3, top1, y0 - 1)),
            "bottom": abs(mean(bottom0, y1 - 3, bottom1, y1 - 1) - mean(bottom0, y1 + 1, bottom1, y1 + 3)),
            "left": abs(mean(x0 + 1, left0, x0 + 3, left1) - mean(x0 - 3, left0, x0 - 1, left1)),
            "right": abs(mean(x1 - 3, right0, x1 - 1, right1) - mean(x1 + 1, right0, x1 + 3, right1)),
        }

    (dx0, dy0, dx1, dy1), (tx0, ty0, tx1, ty1) = BANNER["desktop"], BANNER["terminal"]
    contrast = {
        # Only the stretches of each edge that the other window leaves visible.
        "desktop": edges(BANNER["desktop"], ((dx0 + 16, dx1 - 16), (dx0 + 16, tx0 - 16), (dy0 + 16, dy1 - 16), (dy0 + 16, ty0 - 16))),
        "terminal": edges(BANNER["terminal"], ((tx0 + 16, tx1 - 16), (tx0 + 16, tx1 - 16), (ty0 + 16, ty1 - 16), (ty0 + 16, ty1 - 16))),
    }
    for name, sides in contrast.items():
        assert min(sides.values()) >= 16, (name, sides)
    print("Thumbnail gate passed", {k: {s: round(v) for s, v in e.items()} for k, e in contrast.items()})


def render_cards(page, work, snaps, advances, kept):
    mark = (ROOT / "public/wand.svg").read_text()
    # Use the original paths without the app icon's tile, cropped to the mark.
    mark = re.sub(r"<rect [^>]*/>", "", mark, count=1).replace("<svg ", '<svg class="wand" ', 1)
    mark = mark.replace('width="512" height="512"', "", 1).replace(
        'viewBox="0 0 512 512"', 'viewBox="57 117 406 406"'
    )
    fonts = font_css()

    def window(src, rect, clear=None, small=False):
        # Downsample the full capture once at output density. A browser scaling
        # a large bitmap a second time can blur small file names and line numbers.
        x0, y0, x1, y1 = rect
        width = x1 - x0
        name = f"{src}-raw.png"
        with Image.open(work / name) as source:
            if source.width != 2 * width:
                name = f"{src}-{width}.png"
                source.resize(
                    (2 * width, round(2 * width * source.height / source.width)),
                    Image.Resampling.LANCZOS,
                ).save(work / name)
        return f"""<div class="window{" s" if small else ""}"
        style="left:{x0}px;top:{y0}px;width:{width}px;height:{y1 - y0}px">
        <div class="titlebar"><i></i><i></i><i></i><strong>Repo Wizard</strong></div>
        <img src="{name}" data-original="{src}-raw.png" data-clear="{clear or width}"></div>"""

    def hero(kind, how, surfaces=""):
        return (
            f'<div class="hero">{mark}<h1>Repo Wizard</h1><p class="kind">{kind}</p>'
            f'<p class="how">{how}</p>{surfaces and f"<p class=surfaces>{surfaces}</p>"}</div>'
        )

    def render(name, w, h, body, cls="", term=None):
        path = work / f"{name}.html"
        path.write_text(f"""<!doctype html><meta charset="utf-8"><style>{fonts}{STYLE}</style>
        <body class="{cls}" style="width:{w}px;height:{h}px">{body}</body>""")
        page.open(path.as_uri(), w, h)
        page.settle(".screen" if term else ".window img")
        assert page.js("""[...document.images].every(i=> i.complete && i.naturalWidth > 0 &&
            Math.abs(i.naturalWidth-i.getBoundingClientRect().width*2)<1)""")
        if term:
            check_terminal(page, snaps[TERMINALS[term]["size"]], TERMINALS[term])
        image = framed_capture(page, work)
        assert image.size == (2 * w, 2 * h)
        image.save(work / f"{name}.png", optimize=True)
        print(name, image.size, (work / f"{name}.png").stat().st_size)
        return image

    def framed_terminal(key, rect, small=False):
        spec = TERMINALS[key]
        return terminal(snaps[spec["size"]], spec, advances, rect, small)

    for name in ("workspace", "diff"):
        render(name, 1296, 924, window(name, (48, 48, 1248, 876)))

    # The bare terminal surface: 100 x 28 cells of 8.4 x 20 px and 16 px of padding.
    screen, size = terminal(snaps["100x28"], TERMINALS["tui"], advances)
    assert size == (872, 592), size
    render("tui", 872, 592, screen, "plain", term="tui")

    desktop, term = BANNER["desktop"], BANNER["terminal"]
    banner = render(
        "banner",
        1632,
        656,
        hero(HERO["kind"].replace("of coding", "of<br>coding"), HERO["how"], HERO["surfaces"])
        + window("desktop", desktop, clear=term[0] - desktop[0])
        + framed_terminal("banner", term),
        "banner",
        term="banner",
    )
    cap = check_banner(page, kept)
    check_thumbnail(banner, cap)

    for name, layout, w, h, cls, cells, copy in (
        (
            "social-preview",
            SOCIAL,
            640,
            320,
            "social",
            "small",
            (HERO["kind"].replace("of coding", "of<br>coding"), HERO["how"]),
        ),
        (
            "social-preview-zh-square",
            SQUARE,
            540,
            540,
            "square",
            "card",
            (HERO["zh_kind"], HERO["zh_how"]),
        ),
    ):
        desktop, term = layout["desktop"], layout["terminal"]
        render(
            name,
            w,
            h,
            hero(*copy)
            + window("desktop", desktop, clear=term[0] - desktop[0], small=True)
            + framed_terminal(cells, term, small=True),
            cls,
            term=cells,
        )
        check_overlap(page, kept, layout, name)
        x0, y0, x1, y1 = layout["hero"]
        boxes = page.js("""[...document.querySelectorAll('.hero h1, .hero p, .hero .wand')].map(e => {
            const range = document.createRange(); range.selectNodeContents(e);
            const r = (e.matches('.wand') ? e : range).getBoundingClientRect();
            return [r.left, r.top, r.right, r.bottom]; })""")
        for box in boxes:
            assert x0 <= box[0] and box[2] <= x1 and y0 <= box[1] and box[3] <= y1, (name, box)
            # The hero stays clear of both windows.
            assert not intersects(box, desktop) and not intersects(box, term), (name, box)


def main():
    record = provenance()
    print("Binary", record)
    subprocess.run(["pnpm", "web:build"], cwd=ROOT, check=True)
    icons = set((ROOT / "public/icons").glob("*.svg"))
    assert len(icons) == 89 and all(
        (ROOT / "dist/icons" / p.name).read_bytes() == p.read_bytes() for p in icons
    )
    QA.mkdir(parents=True, exist_ok=True)
    print("QA", QA)
    snaps = {size: snapshot(size) for size in sorted({t["size"] for t in TERMINALS.values()})}
    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        with browser(work) as (page, base):
            kept = sample_views(page, base, work)
            walkthrough(page, base)
            qa_views(page, base)
            check_chart(page)
            advances, fallback = measure_glyphs(page, work, snaps)
            render_cards(page, work, snaps, advances, kept)
        shutil.copyfile(work / "workspace-raw.png", QA / "desktop-1200x800.png")
        shutil.copyfile(QA / "passed-narrow-390x844.png", QA / "desktop-390x844.png")
        shutil.copyfile(work / "tui.png", QA / "tui-100x28.png")
        published = {}
        for name in (*PUBLIC, *QA_VIEWS):
            path = (work if name in PUBLIC else QA) / (name + ".png")
            if name in PUBLIC:
                target = ASSETS / path.name
                if not target.exists() or path.read_bytes() != target.read_bytes():
                    shutil.copyfile(path, target)
            with Image.open(path) as image:
                if name in PUBLIC:
                    published[name] = {"size": list(image.size), "bytes": path.stat().st_size}
                image.resize(
                    (320, round(320 * image.height / image.width)), Image.Resampling.LANCZOS
                ).save(QA / (name + "-320.png"))
    record |= {
        "snapshots": {size: {"run": snap["run"], "rw_version": snap["rw_version"]} for size, snap in snaps.items()},
        "fallback_glyphs": fallback,
        "assets": published,
    }
    (QA / "provenance.json").write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n")
    for name, facts in published.items():
        print(f"{name}.png {facts['size'][0]}x{facts['size'][1]} {facts['bytes']} bytes")


if __name__ == "__main__":
    main()
