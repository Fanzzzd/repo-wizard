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
from pathlib import Path

import websocket
from PIL import Image, ImageChops, ImageStat

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "docs/assets"
QA = Path(os.environ.get("RW_CAPTURE_DIR") or Path(tempfile.gettempdir()) / "repo-wizard-captures")
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
DEMO = "/?demo=1&view=arena&compare=src/deliver.js&theme=paper&scheme=light"
KEYS = ["const key = event.id;", "const key = crypto.randomUUID();"]
CHOICES = {"src/deliver.js": "A", "test/deliver.test.js": "B", "src/retry.js": "A"}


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
                const elements = all(selector).filter(visible);
                state = {selector, toasts, changed:changed.map(rect),
                    elements:elements.map(rect), lines:lines.map(text)};
                if (!elements.length || toasts || (keys.length && ((!changed.length && !document.querySelector('.rw-editor')) ||
                        !keys.every(k => state.lines.includes(k))))) {
                    frames = 0;
                    continue;
                }
                const next = JSON.stringify([state, lines.map(rect),
                    all('.rw-change-row,.rw-source,.rw-path,.rw-code').map(rect)]);
                frames = next === prev ? frames + 1 : 0;
                if (frames >= 2) return state;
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
        return Image.open(io.BytesIO(base64.b64decode(data["data"]))).convert("RGB")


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


def compare_measurements(page, image):
    geometry = page.js("""(() => {
        const box = s => document.querySelector(s).getBoundingClientRect();
        const diff = box('.monaco-diff-editor');
        const panes = [...document.querySelectorAll('.editor.original, .editor.modified')];
        const rows = panes.map(pane => {
            const line = pane.querySelectorAll('.view-line')[11];
            const range = document.createRange();
            range.selectNodeContents(line);
            const {left, right, top, bottom} = range.getBoundingClientRect();
            return {text:line.innerText.replaceAll('\u00a0',' ').trim(),left,right,top,bottom};
        });
        return {rail:box('.rw-change-nav').width, width:diff.width, height:diff.height,
            top:diff.top, seam:box('.editor.modified').left, header:box('.rw-source:last-child').left,
            sample:box('.rw-top .rw-sample').top, rows};
    })()""")
    for key, target, tolerance in [
        ("rail", 264, 1),
        ("width", 936, 2),
        ("height", 592, 2),
        ("top", 156, 0),
        ("seam", 732, 2),
        ("header", 732, 2),
    ]:
        assert abs(geometry[key] - target) <= tolerance, geometry
    assert abs(geometry["seam"] - geometry["header"]) <= 2
    assert 0 <= geometry["sample"] < 56
    rows = geometry.pop("rows")
    assert len(rows) == 2
    for row in rows:
        assert row["text"] == "'Idempotency-Key': key,", row
        # A text range includes font leading. Measure actual ink on white paper.
        box = tuple(round(2 * row[k]) for k in ("left", "top", "right", "bottom"))
        ink = ImageChops.invert(image.crop(box)).getbbox()
        assert ink and ink[3] < box[3] - box[1], (box, ink)
        bottom = (box[1] + ink[3]) / 2
        assert bottom <= 434, bottom
        geometry.setdefault("line12InkBottom", []).append(bottom)
    print("Compare geometry (CSS px)", geometry)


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
        assert lane["width"] >= 16, lane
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
    compare_measurements(page, compare)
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
    page.assert_agent_ui()
    image = page.capture()
    check_indicators(page, image, inline=False)
    image.save(work / "review-raw.png")
    print("Review", rows, "No checks run, toasts", review["toasts"])
    return [line for line in state["lines"] if line in KEYS]


def qa_views(page, base):
    for name, path, selector in [
        ("launchpad", "/", ".rw-start"),
        ("task-dark", "/?demo=1&scheme=dark", "html.dark .rw-editor .view-line"),
        ("review-dark", "/?demo=1&view=review&scheme=dark", "html.dark .rw-review .view-line"),
        ("workspace-narrow", "/?demo=1", ".rw-editor .view-line"),
        ("compare-dark", DEMO.replace("light", "dark"), "html.dark .rw-comparison"),
        ("compare-narrow", DEMO, ".rw-comparison"),
        ("map", "/?demo=1&view=constellation", ".rw-map .rw-node"),
        ("signals", "/?demo=1&view=tarot", ".rw-signal"),
    ]:
        w, h = (390, 844) if name.endswith("-narrow") else (1200, 800)
        page.open(base + path, w, h)
        page.settle(selector, KEYS if name.startswith("compare") else ())
        page.assert_agent_ui()
        image = page.capture()
        if name == "compare-narrow":
            check_indicators(page, image, inline=True)
        image.save(QA / f"{name}-{w}x{h}.png")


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
    page.capture().save(QA / "benchmark-v13-render.png")


def workspace(page, base, work):
    page.open(base + "/?demo=1&scheme=light&theme=paper")
    line = "export async function deliver(event, post) {"
    page.settle(".rw-editor", [line])
    assert page.js("""document.querySelectorAll('.rw-picked-row').length === 3 &&
        document.querySelectorAll('.rw-splitter').length === 3 &&
        document.querySelector('.rw-composer[data-channel="compare"]') &&
        document.querySelectorAll('.rw-sample-slot').length === 2 &&
        document.querySelector('.rw-sample-actions button').innerText.trim() === 'Open Patch Arena' &&
        document.querySelector('.rw-sample-actions button').getBoundingClientRect().bottom < innerHeight &&
        [...document.images].every(i=>i.complete && i.naturalWidth>0)""")
    page.assert_agent_ui()
    page.capture().save(work / "workspace-raw.png")
    page.click("Agent")
    page.settle(".rw-sample-verify")
    page.assert_agent_ui()
    assert page.js("document.querySelectorAll('.rw-sample-slot').length === 1")
    page.capture().save(QA / "agent.png")
    page.click("Compare")
    page.settle('.rw-composer[data-channel="compare"]')
    # Exercise the mounted editor across real file changes. A state-only test
    # won't catch a disposed Monaco instance clearing the next view's DOM.
    page.click("retry.js")
    page.settle(".rw-editor", ["export function shouldRetry(status, attempt) {"])
    page.click("deliver.js")
    page.settle(".rw-editor", [line])
    for part, key in [
        ("explorer", "ArrowRight"),
        ("selection", "ArrowUp"),
        ("composer", "ArrowLeft"),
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
    page.click("Manage")
    page.settle(".rw-meta-row")
    page.js("document.querySelector('.rw-meta-row summary').click()")
    page.settle(".rw-meta-row details[open]")
    page.capture().save(QA / "meta.png")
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
    page.settle('.rw-composer[data-channel="compare"] .rw-paste')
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
    page.settle('.rw-composer[data-channel="clipboard"]')
    page.click("Try example")
    toggle(False)
    page.settle('.rw-composer[data-channel="compare"]')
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
 background:radial-gradient(ellipse at 76% -15%,#ffd2da 0%,#f495e7 21%,transparent 58%),
 radial-gradient(ellipse at 32% 100%,#824af9,transparent 55%),
 linear-gradient(149deg,#be59eb 0%,#9135da 29%,#6f26bf 52%,#361572 100%)}
#sky{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.window{position:absolute;border-radius:14px;overflow:hidden;box-shadow:0 28px 56px -10px #29044475,0 5px 14px #310c552d,0 0 0 1px #ffffff80}
.window>img{width:100%;display:block}
.titlebar{height:28px;display:flex;align-items:center;gap:7px;padding-left:13px;background:linear-gradient(#fcfbff,#f6f4fa);border-bottom:1px solid #dfddeb}
.titlebar i{width:12px;height:12px;border-radius:50%;background:#ff5f57;box-shadow:inset 0 0 0 1px #0001}
.titlebar i+i{background:#ffbd2e}.titlebar i+i+i{background:#28c840}
.titlebar strong{position:absolute;left:50%;transform:translateX(-50%);font-size:12px;color:#474153;font-weight:550}
h1,p{margin:0;position:relative}
h1{font-size:68px;letter-spacing:-2px;line-height:1.12;font-weight:720}
.hero{position:absolute;left:0;top:0;width:553px;height:100%;display:flex;align-items:center;justify-content:center;flex-direction:column;text-align:center;padding-bottom:28px}
.hero p{margin-top:23px;font-size:30px;font-weight:450;line-height:1.37;letter-spacing:-.7px}
.hero .wand{width:196px;margin-bottom:12px}
.wand{display:block;filter:drop-shadow(0 0 14px #ffffff77)}
.small{position:absolute;top:14px;left:28px;display:flex;align-items:center;gap:8px;font-size:17px;font-weight:650;letter-spacing:-.45px}
.small .wand{width:34px}
.social #sky use:not(:last-child){display:none}.social #sky use:last-child{transform:translate(656px,-186px)}.social #sky{opacity:.62}.social{background:linear-gradient(125deg,#7726bc,#7f33da 45%,#ee97ea)}.social h1{position:absolute;top:56px;left:28px;font-size:45px;letter-spacing:-1px}
.social p{position:absolute;left:29px;top:112px;font-size:16px;letter-spacing:-.2px}
.social .window{width:585px;left:28px;top:149px;border-radius:8px}
.social .titlebar{display:none}
.square .small{top:28px;left:34px;font-size:21px}
.square .small .wand{width:43px}
.square h1{top:86px;left:32px;font-size:44px;line-height:1.2;letter-spacing:-1px}
.square p{top:148px;left:35px;font-size:19px}
.square .window{width:464px;left:38px;top:188px}
.square .titlebar{display:flex;height:18px;gap:4px;padding-left:8px}
.square .titlebar strong{font-size:9px}
.square .titlebar i{height:7px;width:7px}
"""


def wallpaper():
    return """<svg id="sky" viewBox="0 0 1440 650" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="veil" x1="0" x2=".9" y1="1" y2=".2">
       <stop stop-color="#5c22ba"/><stop offset=".23" stop-color="#b255ff"/>
       <stop offset=".52" stop-color="#ffa2ed"/><stop offset="1" stop-color="#ffddca"/>
      </linearGradient>
      <linearGradient id="deep" x1=".6" y1="0" x2=".25" y2="1">
       <stop stop-color="#ffb0f9"/><stop offset=".28" stop-color="#a670ff"/>
       <stop offset=".75" stop-color="#5325cc"/><stop offset="1" stop-color="#34188d"/>
      </linearGradient>
      <radialGradient id="orb"><stop stop-color="#fff3db"/><stop offset="1" stop-color="#fff3db" stop-opacity="0"/></radialGradient>
      <path id="star" d="M0-12Q1-1 10 0Q1 1 0 12Q-1 1-10 0Q-1-1 0-12" fill="white"/>
    </defs>
    <ellipse fill="url(#orb)" cx="1310" cy="84" rx="400" ry="270"/>
    <path d="M-80 30C360 454 456-60 1160-58L1260-200H-80Z" fill="url(#veil)" opacity=".34"/>
    <path d="M-30 105C320 386 474 64 940-10" fill="none" stroke="white" opacity=".3"/>
    <path d="M-20 694Q310 695 570 455T1480 65V700H-20" fill="url(#veil)"/>
    <path d="M-30 675Q316 678 598 484T1500 122V700H-30" fill="url(#deep)"/>
    <path d="M-60 584C465 790 570 422 840 519S1370 492 1540 245V710H-60" fill="url(#deep)" opacity=".79"/>
    <path d="M-40 596C465 777 570 420 840 517S1370 489 1540 242" stroke="white" fill="none" opacity=".54"/>
    <g opacity=".85"><use href="#star" x="69" y="203"/><use href="#star" x="442" y="111"/>
    <use href="#star" x="122" y="546"/><use href="#star" x="1399" y="415"/>
    <use href="#star" x="483" y="292"/></g>
    </svg>"""


def framed_capture(page, work):
    """Reject stale or tiled compositor frames before publishing a screenshot."""
    src, left, top, width, height = page.js("""(() => {
        const img = document.querySelector('.window img');
        const r = img.getBoundingClientRect();
        return [img.getAttribute('src'), ...[r.x,r.y,r.width,r.height].map(n=>Math.round(n*devicePixelRatio))];
    })()""")
    with Image.open(work / src) as original:
        expected = original.resize((width, height), Image.Resampling.LANCZOS)
    for _ in range(3):
        image = page.capture()
        # Ignore the rounded edges and allow for the crop on the landscape card.
        region = (24, 24, width - 24, min(height, image.height - top) - 24)
        actual = image.crop((left, top, left + width, top + height)).crop(region)

        # Filter out subpixel differences in Chrome's reduction of the social cards.
        def reduced(im):
            return im.resize((180, 100), Image.Resampling.BOX)

        diff = ImageChops.difference(reduced(actual), reduced(expected.crop(region)))
        if max(ImageStat.Stat(diff).rms) < 5:
            return image
        page.js(
            "new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))"
        )
    raise AssertionError(f"Rendered window does not match {src}")


def render_cards(page, work):
    mark = (ROOT / "public/wand.svg").read_text()
    # Use the original paths with the transparent background of the release banner.
    mark = re.sub(r"<rect [^>]*/>", "", mark, count=1).replace("<svg ", '<svg class="wand" ', 1)
    mark = mark.replace('width="512" height="512"', "", 1).replace(
        'viewBox="0 0 512 512"', 'viewBox="30 72 455 440"'
    )

    def window(src, css=""):
        return f"""<div class="window" style="{css}">
        <div class="titlebar"><i></i><i></i><i></i><strong>Repo Wizard</strong></div>
        <img src="{src}-raw.png"></div>"""

    def render(name, w, h, body, cls=""):
        path = work / f"{name}.html"
        path.write_text(f"""<!doctype html><meta charset="utf-8"><style>{STYLE}</style>
        <body class="{cls}" style="height:{h}px">{wallpaper()}{body}</body>""")
        page.open(path.as_uri(), w, h)
        page.settle(".window img")
        assert page.js("[...document.images].every(i=>i.complete && i.naturalWidth>0)")
        image = framed_capture(page, work)
        assert image.size == (2 * w, 2 * h)
        if name == "banner":
            # Guard against a zero-size SVG clip path silently erasing the mark.
            assert sum(min(rgb) > 244 for rgb in image.crop((330, 230, 760, 590)).getdata()) > 6500
        image.save(work / f"{name}.png", optimize=True)
        print(name, image.size, (work / f"{name}.png").stat().st_size)

    for name in ["workspace", "compare", "review"]:
        render(name, 1296, 924, window(name, "top:48px;left:48px;width:1200px"))
    render(
        "banner",
        1440,
        656,
        f'<div class="hero">{mark}<h1>Repo Wizard</h1><p>Run coding agents.<br>Compare patches.<br>Review every change.</p></div>'
        + window("workspace", "top:38px;left:553px;width:828px"),
    )
    lockup = f'<div class="small">{mark}Repo Wizard</div>'
    # The upper comparison crop includes actual chosen rows, both sources,
    # and the differing key. No reconstructed code or simulated model output.
    render(
        "social-preview",
        640,
        320,
        lockup
        + "<h1>A’s fix. B’s test.</h1><p>Compare AI patches file by file.</p>"
        + window("compare"),
        "social",
    )
    render(
        "social-preview-zh-square",
        540,
        540,
        lockup
        + "<h1>实现选 A，测试选 B</h1><p>把两份 AI 补丁并排看，逐个文件挑。</p>"
        + window("compare"),
        "social square",
    )


def main():
    subprocess.run(["pnpm", "web:build"], cwd=ROOT, check=True)
    QA.mkdir(parents=True, exist_ok=True)
    print("QA", QA)
    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        with browser(work) as (page, base):
            workspace(page, base, work)
            walkthrough(page, base, work)
            qa_views(page, base)
            legacy_check(page, base)
            check_chart(page)
            render_cards(page, work)
        for name in [
            "workspace",
            "compare",
            "review",
            "banner",
            "social-preview",
            "social-preview-zh-square",
            "benchmark-v13-render",
        ]:
            if name == "benchmark-v13-render":
                path = QA / (name + ".png")
            else:
                path = work / (name + ".png")
                target = ASSETS / path.name
                if not target.exists() or path.read_bytes() != target.read_bytes():
                    shutil.copyfile(path, target)
            with Image.open(path) as image:
                image.resize(
                    (320, round(320 * image.height / image.width)), Image.Resampling.LANCZOS
                ).save(QA / (name + "-320.png"))


if __name__ == "__main__":
    main()
