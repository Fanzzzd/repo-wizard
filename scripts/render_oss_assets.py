# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow==11.3.0", "websocket-client==1.8.0"]
# ///
"""Run `uv run scripts/render_oss_assets.py` on macOS with Chrome and PingFang SC."""

import base64
import io
import json
import os
import re
import selectors
import shutil
import subprocess
import tempfile
import time
import urllib.request
from contextlib import closing, contextmanager
from itertools import pairwise
from pathlib import Path

import websocket
from PIL import Image, ImageChops, ImageStat

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "docs/assets"
QA = Path(os.environ.get("RW_CAPTURE_DIR") or "/tmp/rw-v2-qa")
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
DEMO = "/?demo=1&view=arena&compare=src/deliver.js&theme=paper&scheme=light"
KEYS = ["const key = event.id;", "const key = crypto.randomUUID();"]
THREADS = [
    ["Retry webhook on 504", "wt/fix-webhook-504"],
    ["Add jitter to 503 backoff", "wt/backoff-jitter"],
    ["Reject malformed event IDs", "main"],
]
PUBLIC = ("workspace", "compare", "review", "banner", "social-preview", "social-preview-zh-square")
QA_VIEWS = (
    "workbench-dark-1200x800",
    "compare-dark-1200x800",
    "review-dark-1200x800",
    "threads-narrow-390x844",
    "threads-filter-1200x800",
    "workbench-narrow-390x844",
    "compare-narrow-390x844",
    "settings-legacy-1200x800",
)
CHOICES = {"src/deliver.js": "A", "test/deliver.test.js": "B", "src/retry.js": "A"}
# The banner and both cards name the category. Threads and worktrees are
# plumbing most harnesses share, so they stay out of the headline.
HERO = {
    "kind": "A new kind of coding harness.",
    "how": "No chat transcript. Pick the context,<br>compare the patches, check every diff.",
}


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
        self.call(
            "Emulation.setEmulatedMedia",
            features=[
                {"name": "prefers-reduced-motion", "value": "reduce"},
                {"name": "prefers-color-scheme", "value": "light"},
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

    def settle(self, selector, keys=()):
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
                const lines = all('.rw-code .view-line,.rw-editor .view-line').filter(visible);
                const changed = all('.line-insert,.line-delete').filter(visible);
                const toasts = all('[data-toast-root]').length;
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
                if (!ready || !elements.length || toasts || (keys.length && ((!changed.length && !document.querySelector('.rw-editor')) ||
                        !keys.every(k => state.lines.includes(k))))) {
                    frames = 0;
                    continue;
                }
                const next = JSON.stringify([state, lines.map(rect),
                    all('.rw-top,.rw-threads,.rw-spec,.rw-center,.rw-explorer,.rw-change-row,.rw-source,.rw-path,.rw-code,.rw-editor,.insert-sign,.delete-sign,.window').map(rect)]);
                frames = next === prev ? frames + 1 : 0;
                if (frames >= 6) return state;
                prev = next;
            }
            throw Error(JSON.stringify(state));
        }"""
        return self.js(ready, selector, keys)

    def assert_agent_ui(self):
        assert self.js(r"""!document.querySelector('.rw-copy, .rw-response, .rw-paste, [aria-label="Markdown response"]') &&
            !/Copy & Paste|Legacy copy|Generate & Copy Prompt|Paste (raw )?response|Try example|Copy preview|Copy answer/i.test(document.body.innerText)""")
        assert self.js("""!document.querySelector('.rw-task-modes') ||
            [...document.querySelectorAll('.rw-task-modes button')].map(b=>b.innerText.trim()).join('|') === 'Agent|Compare' """)

    def capture(self):
        data = self.call("Page.captureScreenshot", format="png", fromSurface=True)
        image = Image.open(io.BytesIO(base64.b64decode(data["data"]))).convert("RGB")
        assert list(image.size) == self.js("[innerWidth*2,innerHeight*2]")
        return image


@contextmanager
def browser(work):
    # Vite announces its actual port. Use a disposable profile and CDP port, too.
    with (
        subprocess.Popen(
            [ROOT / "node_modules/.bin/vite", "preview", "--host", "127.0.0.1", "--port", "0"],
            cwd=ROOT,
            stdout=subprocess.PIPE,
            text=True,
        ) as server,
        subprocess.Popen(
            [
                CHROME,
                "--headless=new",
                "--force-color-profile=srgb",
                "--no-first-run",
                "--disable-background-networking",
                "--disable-component-update",
                "--remote-debugging-port=0",
                f"--user-data-dir={work / 'profile'}",
                "about:blank",
            ],
            stderr=subprocess.DEVNULL,
        ) as chrome,
    ):
        try:
            with selectors.DefaultSelector() as ready:
                ready.register(server.stdout, selectors.EVENT_READ)
                if not ready.select(timeout=15):
                    raise TimeoutError("Vite preview did not start")
                url = next(
                    m[0]
                    for line in server.stdout
                    if (m := re.search(r"http://127\.0\.0\.1:\d+", line))
                )
            port_file = work / "profile/DevToolsActivePort"
            wait_for(port_file.exists)
            port = port_file.read_text().splitlines()[0]
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list") as response:
                tab = next(t for t in json.load(response) if t["type"] == "page")
            with closing(
                websocket.create_connection(
                    tab["webSocketDebuggerUrl"], suppress_origin=True, timeout=30
                )
            ) as ws:
                yield Page(ws), url
        finally:
            chrome.terminate()
            server.terminate()


def check_layout(page, view, *, narrow=False):
    page.assert_agent_ui()
    layout = page.js("""(() => {
        const all = s => [...document.querySelectorAll(s)];
        const text = s => document.querySelector(s)?.textContent.trim();
        const widths = ['.rw-threads','.rw-center','.rw-explorer'].map(s =>
            document.querySelector(s)?.offsetWidth ?? 0);
        const tabs = all('.rw-change-nav .rw-change-row').map(e=>e.getBoundingClientRect());
        const nodes = all('.rw-top,.rw-zones,.rw-threads,.rw-threads .rw-side-head,.rw-thread-list,.rw-center,.rw-spec,.rw-spec-heading,.rw-explorer,.rw-decision,.rw-path,.rw-source,.rw-change-list');
        const quiet = e => {
            const s = getComputedStyle(e);
            return s.backgroundColor === 'rgba(0, 0, 0, 0)' && s.boxShadow === 'none' &&
                s.borderTopWidth === '0px' && s.borderLeftWidth === '0px';
        };
        return {
            widths, overflow: [document.documentElement,...nodes].filter(e=>e.scrollWidth>e.clientWidth)
                .map(e=>e.className || 'root'),
            header:document.querySelector('.rw-top').offsetHeight,
            threads:all('.rw-thread').map(e=>[e.ariaLabel,e.querySelector('.rw-thread-branch').textContent.trim()]),
            // One project row sits above the list. Search and status stay behind its filter icon.
            rail:[...(document.querySelector('.rw-threads')?.children ?? [])].map(e=>e.classList[0]),
            project:text('.rw-threads .rw-side-head > strong'),
            controls:all('.rw-threads .rw-side-head > button, .rw-threads .rw-side-head > div > button')
                .map(e=>[e.ariaLabel, e.title.length > e.ariaLabel.length, e.offsetWidth, e.offsetHeight]),
            filtering:all('.rw-thread-filtered,.rw-thread-filter-menu,.rw-threads .rw-filter').length,
            boxed:all('.rw-thread:not([aria-current]),.rw-thread-status,.rw-thread-branch').filter(e=>!quiet(e)).length,
            states:all('.rw-thread-row').map(e=>e.dataset.state),
            times:all('.rw-thread-heading small').map(e=>e.textContent),
            sections:all('.rw-thread-label').map(e=>e.textContent.trim()),
            settled:document.querySelector('button.rw-thread-label')?.ariaExpanded,
            badges:all('.rw-thread-status').map(e=>e.textContent),
            active:text('.rw-thread[aria-current] strong'),
            round:text('.rw-round'),
            chips:all('.rw-top .rw-files-toggle .rw-count').map(e=>e.innerText),
            tabs:tabs.map(e=>[e.left,e.top,e.right]),
            transcript:all('[role=log],.chat-bubble,.chat-message,[data-message-role]').length,
            toasts:all('[data-toast-root]').length,
        };
    })()""")
    assert not layout["overflow"] and not layout["transcript"] and not layout["toasts"], layout
    assert layout["header"] == 52 and layout["round"] == "Round 1", layout
    assert layout["chips"] == ["3"], layout
    if narrow:
        assert layout["widths"] == [0, 390, 0], layout
        return
    assert page.js("""[...document.querySelectorAll('.rw-thread .truncate,.rw-original summary .truncate')]
        .every(e=>{
            const range = document.createRange();
            range.selectNodeContents(e);
            return range.getBoundingClientRect().width <= e.getBoundingClientRect().width;
        })"""), layout
    assert layout["threads"] == THREADS and layout["active"] == THREADS[0][0], layout
    assert layout["badges"] == [
        "3 pending" if view == "review" else "2 diff",
        "Draft",
        "Done",
    ], layout
    assert layout["states"] == ["review", "idle", "done"], layout
    assert layout["times"] == ["now", "2m", "1h"], layout
    # No pinned or running thread: one continuous list, then the settled fold.
    assert layout["sections"] == ["Settled (1)"], layout
    assert layout["settled"] == "false", layout
    assert layout["rail"] == ["rw-side-head", "rw-thread-list", "rw-splitter"], layout
    assert layout["project"] == "outbox", layout
    assert layout["controls"] == [
        [label, True, 26, 26]
        for label in ("Filter threads", "New worktree thread", "New thread")
    ], layout
    assert not layout["filtering"] and not layout["boxed"], layout
    assert page.js("""[...document.querySelectorAll('.rw-thread-dot')].every(e =>
        e.offsetWidth === 6 && e.offsetHeight === 6)""")
    assert layout["widths"] == ([228, 704, 268] if view == "workspace" else [228, 972, 0]), layout
    if view == "workspace":
        assert page.js("""(() => {
            const spec = document.querySelector('.rw-spec');
            const file = document.querySelector('.rw-file-view');
            const tokens = [...document.querySelectorAll('.rw-picked-row small')].map(e=>+e.innerText);
            return spec.dataset.channel==='compare' && spec.dataset.collapsed==='false' &&
                spec.offsetHeight <= 225 && file.offsetHeight >= 0.7 * file.parentElement.offsetHeight &&
                document.querySelector('#instructions').value.includes('504') &&
                document.querySelector('.rw-spec-heading .rw-branch').innerText==='wt/fix-webhook-504' &&
                document.querySelector('.rw-file-toolbar strong').innerText==='src/deliver.js' &&
                document.querySelectorAll('.rw-tree-row input:checked:not([aria-checked])').length===3 &&
                document.querySelectorAll('.rw-tree-row img').length===13 &&
                tokens.length===3 && tokens.every((n,i)=>n>0 && (!i || n<=tokens[i-1])) &&
                document.querySelector('.rw-total strong').innerText==='~'+tokens.reduce((a,b)=>a+b)+' tokens';
        })()"""), layout
        # The spec never scrolls, the thread title is whole and the run hint
        # says what Open Patch Arena leads to.
        assert page.js("""(() => {
            const spec = document.querySelector('.rw-spec');
            const title = document.querySelector('.rw-spec-heading h1');
            return spec.scrollHeight <= spec.clientHeight && title.scrollWidth <= title.clientWidth &&
                document.querySelector('.rw-run-hint').innerText === '2 prepared patches. You pick per file.' &&
                document.querySelector('.rw-format span').innerText === 'Format' &&
                [...document.querySelectorAll('.rw-file-toolbar .rw-mode button')]
                    .map(b => b.innerText + ':' + b.ariaPressed).join('|') === 'Full:true|Outline:false';
        })()"""), layout
    else:
        tabs = layout["tabs"]
        assert len(tabs) == 3 and len({tab[1] for tab in tabs}) == 1, tabs
        assert all(i[2] <= j[0] for i, j in pairwise(tabs)), tabs
        assert page.js(
            "document.querySelector('.rw-original summary strong').innerText==='Original task'"
        )
    print(view, "layout (CSS px)", layout["widths"], layout["badges"])


def check_diff(page, image, view):
    check_layout(page, view)
    geometry = page.js("""(() => {
        const box = s => document.querySelector(s).getBoundingClientRect();
        const diff = box('.monaco-diff-editor.side-by-side');
        const panes = [...document.querySelectorAll('.editor.original, .editor.modified')];
        const lines = panes.map(pane=>[...pane.querySelectorAll('.view-line')].map(line=>{
            const range = document.createRange();
            range.selectNodeContents(line);
            const {left, right, top, bottom} = range.getBoundingClientRect();
            return {text:line.innerText.replaceAll('\u00a0',' ').trim(),left,right,top,bottom};
        }));
        return {width:diff.width,height:diff.height,top:diff.top,
            seam:box('.editor.modified').left,header:box('.rw-source:last-child').left,lines};
    })()""")
    lines = geometry.pop("lines")
    assert geometry["width"] == 972 and geometry["height"] >= 520, geometry
    assert abs(geometry["seam"] - 714) <= 2 and abs(geometry["header"] - geometry["seam"]) <= 2, (
        geometry
    )
    assert len(lines) == 2
    for pane, limit in zip(lines, (geometry["seam"], 1200)):
        assert all(line["right"] <= limit for line in pane if line["text"]), pane
    # Test the composited pixels. CSS colors alone miss Monaco overlay order.
    for i, (start, end) in enumerate([(228, 714), (714, 1200)]):
        crop = image.crop((2 * start, 2 * round(geometry["top"]), 2 * end, 2 * 748))
        colors = crop.getcolors(crop.width * crop.height)
        targets = (
            [(255, 243, 201), (255, 223, 122)]
            if view == "compare"
            else [[(252, 235, 237)], [(229, 245, 236)]][i]
        )
        for target in targets:
            # Alpha compositing can round the result by one level per layer.
            matches = sum(
                n for n, rgb in colors if max(abs(a - b) for a, b in zip(rgb, target)) <= 2
            )
            assert matches > 1000, (target, matches, sorted(colors, reverse=True)[:10])
    if view == "compare":
        for pane, key in zip(lines, KEYS):
            assert pane[5]["text"] == key and pane[11]["text"] == "'Idempotency-Key': key,", pane
        assert lines[0][5]["top"] == lines[1][5]["top"]
        assert page.js("document.querySelectorAll('.rw-compare-rule').length===2")
    else:
        assert page.js("""[...document.querySelectorAll('.rw-source strong')].map(e=>e.innerText).join('|')
            ==='Snapshot|Selected · A'""")
    print(view, "Monaco (CSS px)", geometry)


def check_indicators(page, image, *, inline):
    # Inline Monaco paints both signs in the modified pane, including the deletion zone.
    pane = ".editor.modified" if inline else ".editor"
    lanes = page.js(
        """pane => [...document.querySelectorAll(
        '.monaco-diff-editor ' + pane + ' :is(.insert-sign,.delete-sign)'
    )].map(e => e.getBoundingClientRect().toJSON())""",
        pane,
    )
    assert len(lanes) == (2 if inline else 4), lanes
    for lane in lanes:
        assert lane["width"] == 18, lane
        box = tuple(round(2 * lane[k]) for k in ("left", "top", "right", "bottom"))
        ink = ImageChops.invert(image.crop(box)).getbbox()
        assert ink, lane
        left, right = ink[0], box[2] - box[0] - ink[2]
        # Allow one raster pixel of variation between the two antialiased tips.
        assert min(left, right) >= 6 and abs(left - right) <= 1, (lane, ink)
        print("Indicator lane (CSS px)", lane["width"], "white margins (PNG px)", left, right)


def walkthrough(page, base, work):
    page.open(base + DEMO)
    assert len(page.settle(".rw-comparison", KEYS)["changed"]) == 2
    assert page.js("document.querySelectorAll('.rw-change-list [data-chosen=true]').length") == 0
    for label in [
        "Use A",
        "deliver.test.js",
        "Use B",
        "retry.js",
        "Use shared version",
        "deliver.js",
    ]:
        page.click(label)
    state = page.settle(".rw-comparison", KEYS)
    assert len(state["changed"]) == 2
    assert page.js("""document.documentElement.dataset.theme === 'paper' &&
        !document.documentElement.classList.contains('dark') &&
        document.querySelector('.rw-path strong').innerText === 'src/deliver.js'""")
    rows = page.js("[...document.querySelectorAll('.rw-change-row')].map(row => row.ariaLabel)")
    assert rows == [
        f"{path} · {'Identical' if path == 'src/retry.js' else 'Different'} · Using {slot}"
        for path, slot in CHOICES.items()
    ], rows
    page.assert_agent_ui()
    compare = page.capture()
    check_diff(page, compare, "compare")
    compare.save(work / "compare-raw.png")
    print("Compare", rows, "toasts", state["toasts"])

    page.click("Review 3 files")
    wait_for(lambda: page.js("!!document.querySelector('.rw-review-file')"))
    if page.js("document.querySelector('.rw-path strong').innerText") != "src/deliver.js":
        page.click("deliver.js")
    review = page.settle(
        ".rw-review .monaco-diff-editor", ["'Idempotency-Key': crypto.randomUUID(),", KEYS[0]]
    )
    rows = page.js("[...document.querySelectorAll('.rw-review-file')].map(row => row.ariaLabel)")
    assert sorted(rows) == sorted(f"{path} · {slot} · Pending" for path, slot in CHOICES.items()), (
        rows
    )
    assert page.js("document.querySelector('.rw-checks').innerText.startsWith('No checks run')")
    # The sample cannot run a check: the control says so and no verdict shows.
    assert page.js("""(() => {
        const run = document.querySelector('.rw-check-line button');
        return run.innerText.trim() === 'Run check' && run.disabled &&
            !document.querySelector('.rw-verified') &&
            /^Selected · A \\+\\d+ −\\d+$/.test(
                document.querySelectorAll('.rw-source')[1].innerText.replace(/\\s+/g, ' '));
    })()""")
    page.assert_agent_ui()
    image = page.capture()
    check_diff(page, image, "review")
    check_indicators(page, image, inline=False)
    image.save(work / "review-raw.png")
    print("Review", rows, "No checks run, toasts", review["toasts"])
    # Keep the highlighted sixth line fully visible in the landscape social crop.
    return max(rect["bottom"] for rect in state["changed"])


def qa_views(page, base):
    for name, path, selector in [
        ("launchpad", "/", ".rw-start"),
        ("workbench-dark", "/?demo=1&scheme=dark", "html.dark .rw-editor .view-line"),
        ("review-dark", "/?demo=1&view=review&scheme=dark", "html.dark .rw-review .view-line"),
        ("workbench-narrow", "/?demo=1", ".rw-editor .view-line"),
        ("compare-dark", DEMO.replace("light", "dark"), "html.dark .rw-comparison"),
        ("compare-narrow", DEMO, ".rw-comparison"),
        ("map", "/?demo=1&view=constellation", ".rw-map .rw-node"),
        ("signals", "/?demo=1&view=tarot", ".rw-signal"),
    ]:
        w, h = (390, 844) if name.endswith("-narrow") else (1200, 800)
        page.open(base + path, w, h)
        page.settle(selector, KEYS if name.startswith("compare") else ())
        page.assert_agent_ui()
        if name == "workbench-dark":
            page.js("document.activeElement.blur()")
            page.settle(selector)
        if name.endswith("-narrow"):
            check_layout(page, name, narrow=True)
        if name == "workbench-dark":
            check_layout(page, "workspace")
        if f"{name}-{w}x{h}" not in QA_VIEWS:
            continue
        image = page.capture()
        if name == "compare-narrow":
            # Monaco's inline deletion zone can paint after its DOM bounds settle.
            for _ in range(4):
                page.settle(selector, KEYS)
                frame = page.capture()
                if not ImageChops.difference(image, frame).getbbox():
                    break
                image = frame
            else:
                raise AssertionError("Inline diff pixels did not settle")
            check_indicators(page, image, inline=True)
        image.save(QA / f"{name}-{w}x{h}.png")
        if name == "workbench-narrow":
            page.js("document.querySelector('button[aria-label=Threads]').click()")
            page.settle(".rw-files-drawer .rw-thread")
            page.click("Settled (1)")
            page.settle(".rw-thread[aria-label='Drop stale retry headers']")
            assert page.js("""[...document.querySelectorAll('.rw-thread')].map(e=>e.ariaLabel)""") == [
                *[title for title, _ in THREADS], "Drop stale retry headers"
            ]
            page.capture().save(QA / "threads-narrow-390x844.png")
            page.js("document.querySelector('.rw-files-drawer button[aria-label=Close]').click()")
            wait_for(lambda: page.js("!document.querySelector('.rw-files-drawer')"))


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


def workspace(page, base, work):
    page.open(base + "/?demo=1&scheme=light&theme=paper")
    line = "export async function deliver(event, post) {"
    page.settle(".rw-editor", [line])
    # Release the blinking caret before capturing a static product frame.
    page.js("document.activeElement.blur()")
    page.settle(".rw-editor", [line])
    check_layout(page, "workspace")
    assert page.js("""document.querySelectorAll('.rw-picked-row').length === 3 &&
        document.querySelectorAll('.rw-splitter').length === 3 &&
        document.querySelector('.rw-spec[data-channel="compare"]') &&
        document.querySelectorAll('.rw-sample-slot').length === 2 &&
        document.querySelector('.rw-dispatch-box > button').innerText.trim() === 'Open Patch Arena' &&
        document.querySelector('.rw-dispatch-box > button').getBoundingClientRect().bottom < innerHeight &&
        [...document.images].every(i=>i.complete && i.naturalWidth>0)""")
    page.assert_agent_ui()
    assert page.js("""(() => {
        const editor=document.querySelector('.rw-editor').getBoundingClientRect();
        const lines=[...document.querySelectorAll('.rw-editor .view-line')];
        return lines.length===21 && lines.at(-1).getBoundingClientRect().bottom<=editor.bottom;
    })()""")
    page.capture().save(work / "workspace-raw.png")
    page.click("Agent")
    page.settle(".rw-sample-verify")
    page.assert_agent_ui()
    assert page.js("document.querySelectorAll('.rw-sample-slot').length === 1")
    page.click("Compare")
    page.settle('.rw-spec[data-channel="compare"]')
    # Exercise the mounted editor across real file changes. A state-only test
    # won't catch a disposed Monaco instance clearing the next view's DOM.
    page.click("retry.js")
    page.settle(".rw-editor", ["export function shouldRetry(status, attempt) {"])
    page.click("deliver.js")
    page.settle(".rw-editor", [line])
    for part, key in [
        ("explorer", "ArrowLeft"),
        ("selection", "ArrowUp"),
        ("threads", "ArrowRight"),
    ]:
        width = """part=>{
            const handle=document.querySelector('[aria-label="Resize '+part+'"]');
            handle.focus();
            const box=handle.parentElement.getBoundingClientRect();
            return part==='selection' ? box.height : box.width;
        }"""
        before = page.js(width, part)
        for press in [key, "Enter"]:
            for event in ["keyDown", "keyUp"]:
                page.call("Input.dispatchKeyEvent", type=event, key=press, code=press)
            after = page.js(width, part)
            assert abs(after - before - (0 if press == "Enter" else 16)) < 0.6, (
                part,
                before,
                after,
            )
    assert page.js("""[...document.querySelectorAll('.rw-attach .rw-chip')]
        .map(b => b.innerText.split('\\n')[0]).join('|')""") == "File tree|Git diff|Terminal|Rules"
    page.js("""document.querySelector('.rw-attach button[aria-label^="Rules"]').click()""")
    page.settle(".rw-meta-row")
    page.js("document.querySelector('.rw-meta-row summary').click()")
    page.settle(".rw-meta-row details[open]")
    page.call(
        "Input.dispatchKeyEvent",
        type="keyDown",
        key="Escape",
        code="Escape",
        windowsVirtualKeyCode=27,
    )
    wait_for(lambda: page.js("!document.querySelector('[aria-modal=true]')"))
    page.click("Open Patch Arena")
    page.settle(".rw-comparison", KEYS)
    page.assert_agent_ui()
    print("Agent and Compare tabs, file switches, three separators and Patch Arena passed")


def thread_filter(page, base):
    """Search and status live behind the project row's filter icon."""
    press = "label => document.querySelector(`.rw-threads [aria-label=\"${label}\"]`).click()"
    titles = "[...document.querySelectorAll('.rw-thread')].map(e => e.ariaLabel)"
    page.open(base + "/?demo=1&scheme=light&theme=paper")
    page.settle(".rw-editor .view-line")
    page.js(press, "Filter threads")
    page.settle(".rw-thread-filter-menu")
    assert page.js("""(() => {
        const menu = document.querySelector('.rw-thread-filter-menu').getBoundingClientRect();
        const rail = document.querySelector('.rw-threads').getBoundingClientRect();
        return document.activeElement.ariaLabel === 'Search threads…' &&
            menu.left >= rail.left && menu.right <= rail.right;
    })()""")
    options = page.js("""[...document.querySelectorAll('.rw-thread-filter-menu .rw-option')].map(e =>
        [e.ariaLabel, e.querySelector('small')?.textContent ?? '', e.ariaPressed])""")
    assert options == [
        ["Active", "3", "true"],
        ["Working", "", "false"],
        ["Done", "1", "false"],
        ["Settled", "1", "false"],
        ["Archived", "", "false"],
        ["All", "4", "false"],
    ], options
    page.capture().save(QA / "threads-filter-1200x800.png")
    page.js(press, "Settled")
    wait_for(lambda: page.js("!document.querySelector('.rw-thread-filter-menu')"))
    page.settle(".rw-thread-filtered")
    assert page.js("document.querySelector('.rw-thread-filtered').innerText.trim()") == (
        "Filter Settled"
    )
    assert page.js(titles) == ["Drop stale retry headers"]
    page.js(press, "Clear thread filter")
    wait_for(lambda: page.js("!document.querySelector('.rw-thread-filtered')"))
    assert page.js(titles) == [title for title, _ in THREADS]
    print("Thread filter menu, status pick, chip and reset passed", options)


def legacy_check(page, base):
    # Use the same Settings control as a person would. The disposable Chrome
    # profile is isolated and no opt-in view is used for publication.
    def toggle(enabled):
        page.js("document.querySelector('[aria-label=Settings]').click()")
        page.settle(".rw-legacy-settings")
        assert (
            page.js("document.querySelector('.rw-legacy-settings [role=switch]').ariaChecked")
            == str(not enabled).lower()
        )
        if enabled:
            page.capture().save(QA / "settings-legacy-1200x800.png")
        page.click("Enable legacy Copy & Paste workflow")
        page.click("Save settings")
        wait_for(lambda: page.js("!document.querySelector('[aria-modal=true]')"))
        wait_for(
            lambda: page.js(
                "value=>JSON.parse(localStorage.getItem('app-settings.json'))?.legacyClipboardEnabled===value",
                enabled,
            )
        )

    page.open(base + "/?demo=1&manual=1&legacyClipboardEnabled=true")
    page.settle(".rw-sample-agents")
    page.assert_agent_ui()
    toggle(True)
    page.open(base + "/?demo=1")
    page.settle('.rw-spec[data-channel="compare"] .rw-paste')
    page.click("Legacy copy")
    page.click("Try example")
    page.click("Review")
    page.settle(".rw-review .monaco-diff-editor", [KEYS[0]])
    assert page.js("document.querySelector('.rw-sources').innerText.includes('Clipboard')")
    page.click("Simulate apply")
    wait_for(lambda: page.js("!!document.querySelector('[data-status=applied]')"))
    page.click("deliver.js")
    page.click("Simulate revert")
    wait_for(lambda: page.js("!document.querySelector('[data-status=applied]')"))
    page.click("Finish review…")
    page.click("End simulation")
    page.settle('.rw-spec[data-channel="clipboard"]')
    page.click("Try example")
    toggle(False)
    page.settle('.rw-spec[data-channel="compare"]')
    page.assert_agent_ui()
    page.open(base + "/?demo=1")
    page.settle(".rw-sample-agents")
    page.assert_agent_ui()
    print("Legacy Settings opt-in, reload, review, apply, revert and opt-out passed")


# Each product view is a single unedited Chrome capture. Only the surrounding
# presentation frame, wallpaper and type are drawn here.
STYLE = """
*{box-sizing:border-box}
body{margin:0;overflow:hidden;color:white;font-family:system-ui,"PingFang SC",sans-serif;
 background:radial-gradient(ellipse at 22% 18%,#d476f7 0%,transparent 56%),
 radial-gradient(ellipse at 85% 90%,#4d1fa8 0%,transparent 62%),
 linear-gradient(142deg,#bf56ec 0%,#9037db 46%,#5f24b8 100%)}
#sky{display:none}
.window{position:absolute;border-radius:14px;overflow:hidden;box-shadow:0 24px 56px -12px rgba(24,6,48,0.46),0 4px 14px rgba(24,6,48,0.22),0 0 0 1px rgba(255,255,255,0.26)}
.window>img{width:100%;display:block}
.titlebar{height:28px;display:flex;align-items:center;gap:7px;padding-left:13px;background:linear-gradient(#fcfbff,#f6f4fa);border-bottom:1px solid #dfddeb}
.titlebar i{width:12px;height:12px;border-radius:50%;background:#ff5f57;box-shadow:inset 0 0 0 1px #0001}
.titlebar i+i{background:#ffbd2e}.titlebar i+i+i{background:#28c840}
.titlebar strong{position:absolute;left:50%;transform:translateX(-50%);font-size:12px;color:#474153;font-weight:550}
h1,p{margin:0;position:relative}
h1{font-size:68px;letter-spacing:-2px;line-height:1.12;font-weight:720}
.hero{position:absolute;left:0;top:0;width:553px;height:100%;display:flex;align-items:center;justify-content:center;flex-direction:column;text-align:center;padding-bottom:28px}
.hero .kind{margin-top:18px;font-size:33px;font-weight:620;line-height:1.2;letter-spacing:-.9px}
.hero .how{margin-top:15px;font-size:22px;font-weight:480;line-height:1.38;letter-spacing:-.3px;color:#ffffffdb}
.hero .wand{width:184px;margin-bottom:10px}
.wand{display:block;filter:drop-shadow(0 0 14px #ffffff77)}
.small{position:absolute;top:9px;left:28px;display:flex;align-items:center;gap:8px;font-size:17px;font-weight:650;letter-spacing:-.45px}
.small .wand{width:34px}
.social{background:radial-gradient(ellipse at 18% 12%,#cf6df5 0%,transparent 55%),linear-gradient(135deg,#8c34d6 0%,#6c29bf 52%,#4c1c94 100%)}.social h1{position:absolute;top:50px;left:28px;font-size:38px;letter-spacing:-1px;word-spacing:1px}
.social p{position:absolute;left:29px;top:99px;font-size:16px;letter-spacing:-.2px}
.social .window{left:26px;top:131px;border-radius:8px}
.social .titlebar{display:none}
.square .small{top:28px;left:34px;font-size:21px}
.square .small .wand{width:43px}
.square h1{top:86px;left:32px;font-size:44px;line-height:1.2;letter-spacing:-1px}
.square p{top:148px;left:35px;font-size:19px}
.square .window{left:36px;top:188px}
.square .titlebar{display:flex;height:18px;gap:4px;padding-left:8px}
.square .titlebar strong{font-size:9px}
.square .titlebar i{height:7px;width:7px}
"""


def framed_capture(page, work):
    """Reject stale or tiled compositor frames before publishing a screenshot."""
    src, left, top, width, height = page.js("""(() => {
        const img = document.querySelector('.window img');
        const r = img.getBoundingClientRect();
        return [img.dataset.original, ...[r.x,r.y,r.width,r.height].map(n=>Math.round(n*devicePixelRatio))];
    })()""")
    with Image.open(work / src) as original:
        expected = original.resize((width, height), Image.Resampling.LANCZOS)
    for _ in range(3):
        image = page.capture()
        # Ignore the rounded edges and allow for the crop on the landscape card.
        region = (24, 24, width - 24, min(height, image.height - top) - 24)
        actual = image.crop((left, top, left + width, top + height)).crop(region)

        # Ignore minor compositor differences around antialiased text.
        def reduced(im):
            return im.resize((180, 100), Image.Resampling.BOX)

        diff = ImageChops.difference(reduced(actual), reduced(expected.crop(region)))
        if max(ImageStat.Stat(diff).rms) < 5:
            return image
        page.js(
            "new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))"
        )
    raise AssertionError(f"Rendered window does not match {src}")


def render_cards(page, work, changed_bottom):
    mark = (ROOT / "public/wand.svg").read_text()
    # Use the original paths with the transparent background of the release banner.
    mark = re.sub(r"<rect [^>]*/>", "", mark, count=1).replace("<svg ", '<svg class="wand" ', 1)
    mark = mark.replace('width="512" height="512"', "", 1).replace(
        'viewBox="0 0 512 512"', 'viewBox="30 72 455 440"'
    )

    def window(src, css="", width=1200):
        # Downsample the full capture once at output density. A browser scaling
        # a large bitmap a second time can blur small file names and line numbers.
        raw = work / f"{src}-raw.png"
        name = raw.name
        if width != 1200:
            name = f"{src}-{width}.png"
            with Image.open(raw) as source:
                source.resize(
                    (2 * width, round(2 * width * source.height / source.width)),
                    Image.Resampling.LANCZOS,
                ).save(work / name)
        return f"""<div class="window" style="width:{width}px;{css}">
        <div class="titlebar"><i></i><i></i><i></i><strong>Repo Wizard</strong></div>
        <img src="{name}" data-original="{src}-raw.png"></div>"""

    def render(name, w, h, body, cls=""):
        path = work / f"{name}.html"
        path.write_text(f"""<!doctype html><meta charset="utf-8"><style>{STYLE}</style>
        <body class="{cls}" style="height:{h}px">{body}</body>""")
        page.open(path.as_uri(), w, h)
        page.settle(".window img")
        assert page.js("[...document.images].every(i=>i.complete && i.naturalWidth>0)")
        assert page.js("""[...document.images].every(i=>
            Math.abs(i.naturalWidth-i.getBoundingClientRect().width*2)<1)""")
        if name == "social-preview":
            bottom = page.js(
                """y => {
                const r=document.querySelector('.window img').getBoundingClientRect();
                return r.top + y*r.width/1200;
            }""",
                changed_bottom,
            )
            assert bottom <= h - 8, (bottom, h)
        image = framed_capture(page, work)
        assert image.size == (2 * w, 2 * h)
        if name == "banner":
            # Guard against a zero-size SVG clip path silently erasing the mark.
            assert sum(min(rgb) > 244 for rgb in image.crop((330, 230, 760, 590)).getdata()) > 6500
        image.save(work / f"{name}.png", optimize=True)
        print(name, image.size, (work / f"{name}.png").stat().st_size)

    for name in ["workspace", "compare", "review"]:
        render(name, 1296, 924, window(name, "top:48px;left:48px"))
    render(
        "banner",
        1440,
        656,
        # Say what the product is first. How it works comes second and smaller.
        f'<div class="hero">{mark}<h1>Repo Wizard</h1><p class="kind">{HERO["kind"]}</p>'
        f'<p class="how">{HERO["how"]}</p></div>'
        + window("workspace", "top:38px;left:553px", width=828),
    )
    assert page.js("""(() => {
        const hero = document.querySelector('.hero').getBoundingClientRect();
        return [...document.querySelectorAll('.hero h1, .hero p')].every(e => {
            const range = document.createRange();
            range.selectNodeContents(e);
            const r = range.getBoundingClientRect();
            return r.left >= hero.left + 20 && r.right <= hero.right - 20;
        });
    })()""")
    lockup = f'<div class="small">{mark}Repo Wizard</div>'
    # The upper comparison crop includes actual chosen rows, both sources,
    # and the differing key. No reconstructed code or simulated model output.
    render(
        "social-preview",
        640,
        320,
        lockup
        + f"<h1>{HERO['kind']}</h1><p>No chat transcript. Keep A’s fix and B’s test, file by file.</p>"
        + window("compare", width=588),
        "social",
    )
    render(
        "social-preview-zh-square",
        540,
        540,
        lockup
        + "<h1>一种新的编程 harness</h1><p>没有聊天记录。实现选 A，测试选 B，逐个文件挑。</p>"
        + window("compare", width=468),
        "social square",
    )


def main():
    subprocess.run(["pnpm", "web:build"], cwd=ROOT, check=True)
    icons = set((ROOT / "public/icons").glob("*.svg"))
    assert len(icons) == 89 and all(
        (ROOT / "dist/icons" / p.name).read_bytes() == p.read_bytes() for p in icons
    )
    QA.mkdir(parents=True, exist_ok=True)
    print("QA", QA)
    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        with browser(work) as (page, base):
            workspace(page, base, work)
            changed_bottom = walkthrough(page, base, work)
            qa_views(page, base)
            thread_filter(page, base)
            legacy_check(page, base)
            check_chart(page)
            render_cards(page, work, changed_bottom)
        for name in (*PUBLIC, *QA_VIEWS):
            path = (work if name in PUBLIC else QA) / (name + ".png")
            if name in PUBLIC:
                target = ASSETS / path.name
                if not target.exists() or path.read_bytes() != target.read_bytes():
                    shutil.copyfile(path, target)
            with Image.open(path) as image:
                image.resize(
                    (320, round(320 * image.height / image.width)), Image.Resampling.LANCZOS
                ).save(QA / (name + "-320.png"))


if __name__ == "__main__":
    main()
