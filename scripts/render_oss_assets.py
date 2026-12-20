# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow==11.3.0", "websocket-client==1.8.0"]
# ///
"""Run `uv run scripts/render_oss_assets.py` on macOS with Chrome and PingFang SC."""

import base64
import io
import json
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
from PIL import Image, ImageChops

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "docs/assets"
QA = Path("/tmp/rw-qa-shots")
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
                const lines = all('.rw-code .view-line').filter(visible);
                const changed = all('.line-insert,.line-delete').filter(visible);
                const toasts = all('[data-toast-root]').length;
                const elements = all(selector).filter(visible);
                state = {selector, toasts, changed:changed.map(rect),
                    elements:elements.map(rect), lines:lines.map(text)};
                if (!elements.length || toasts || (keys.length && (!changed.length ||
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
            sample:box('.rw-path .rw-sample').top, rows};
    })()""")
    for key, target, tolerance in [
        ("rail", 256, 1),
        ("width", 944, 2),
        ("height", 596, 2),
        ("top", 152, 0),
        ("seam", 728, 2),
        ("header", 728, 2),
    ]:
        assert abs(geometry[key] - target) <= tolerance, geometry
    assert abs(geometry["seam"] - geometry["header"]) <= 2
    assert 52 <= geometry["sample"] < 100
    rows = geometry.pop("rows")
    assert len(rows) == 2
    for row in rows:
        assert row["text"] == "'Idempotency-Key': key,", row
        # A text range includes font leading. Measure actual ink on white paper.
        box = tuple(round(2 * row[k]) for k in ("left", "top", "right", "bottom"))
        ink = ImageChops.invert(image.crop(box)).getbbox()
        assert ink and ink[3] < box[3] - box[1], (box, ink)
        bottom = (box[1] + ink[3]) / 2
        assert bottom <= 426, bottom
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
    compare = page.capture()
    compare_measurements(page, compare)
    compare.save(work / "compare.png", optimize=True)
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
    image = page.capture()
    check_indicators(page, image, inline=False)
    image.save(work / "review.png", optimize=True)
    print("Review", rows, "No checks run, toasts", review["toasts"])
    return [line for line in state["lines"] if line in KEYS]


def qa_views(page, base):
    for name, path, selector in [
        ("launchpad", "/", ".rw-start"),
        ("task", "/?demo=1&view=workspace", ".rw-task-footer"),
        ("compare-dark", DEMO.replace("light", "dark"), "html.dark .rw-comparison"),
        ("compare-narrow", DEMO, ".rw-comparison"),
        ("map", "/?demo=1&view=constellation", ".rw-map .rw-node"),
        ("signals", "/?demo=1&view=tarot", ".rw-signal"),
    ]:
        w, h = (390, 844) if name == "compare-narrow" else (1200, 800)
        page.open(base + path, w, h)
        page.settle(selector, KEYS if name.startswith("compare") else ())
        image = page.capture()
        if name == "compare-narrow":
            check_indicators(page, image, inline=True)
        image.save(QA / f"{name}-{w}x{h}.png")


# Layout uses output pixels. CSS y positions are box tops, SVG y positions are baselines.
STYLE = """
* { box-sizing:border-box; }
body { margin:0; color:#191C20; background:#F7F7F2; font-family:Sans; white-space:nowrap; }
div, img { position:absolute; }
b, .mono { font-family:Mono; }
b { display:inline-grid; place-items:center; color:#41474D; border:2px solid #747A80;
    border-radius:18%; font-weight:600; line-height:1; }
.selected { color:white; background:#184ABD; border-color:#184ABD; }
.file,.code { display:flex; align-items:center; font-family:Mono; }
.file { font-weight:600; }
mark { background:#FFDF7A; color:inherit; }
.secondary { color:#41474D; }
.sheet { border:2px solid #D9DCD4; background:white; }
.rule { background:#D9DCD4; }
.zh { font-family:"PingFang SC",Sans; }
"""


def wordmark(x, y, size, font):
    mark = (ROOT / "dist/observatory.svg").as_uri()
    return f"""
        <img style="left:{x}px;top:{y}px;width:{size}px;height:{size}px" src="{mark}">
        <div style="left:{x + size + 16}px;top:{y}px;font:600 {font}px/{size}px Sans">Repo Wizard</div>"""


def cell(letter, chosen, size, font):
    return (
        f'<b class="{"selected" if chosen else ""}" style="width:{size}px;height:{size}px;'
        f'font-size:{font}px">{letter}</b>'
    )


def files(square=False):
    x, y, step, size, font = (112, 756, 94, 60, 38) if square else (88, 392, 68, 48, 28)
    rows = []
    for i, name in enumerate(("deliver.js", "deliver.test.js")):
        marks = "".join(cell(c, j == i, size, font) for j, c in enumerate("AB"))
        rows.append(f"""<div class="file" style="left:{x}px;top:{y + i * step}px;gap:8px;font-size:{font}px">
            {marks}<span style="margin-left:8px">{name}</span></div>""")
    return "".join(rows)


def excerpts(lines, square=False):
    x, y, step, size, font, gap = (
        (112, 526, 90, 60, 36, 26) if square else (528, 394, 68, 44, 28, 16)
    )
    assert lines == KEYS
    rows = []
    for i, line in enumerate(lines):
        prefix, expression = line[:-1].split(" = ")
        mark = cell("AB"[i], i == 0, size, font)
        rows.append(f"""<div class="code" style="left:{x}px;top:{y + i * step}px;gap:{gap}px;font-size:{font}px">
            {mark}<span>{prefix} = <mark>{expression}</mark>;</span></div>""")
    return "".join(rows)


def artboards(lines):
    yield (
        "banner",
        2400,
        204,
        f"""
        {wordmark(64, 78, 48, 38)}
        <div class="file" style="left:512px;top:58px;gap:24px;font:600 64px/88px Mono">
            {cell("A", True, 88, 56)}deliver.js</div>
        <div class="file" style="left:1456px;top:58px;gap:24px;font:600 64px/88px Mono">
            {cell("B", True, 88, 56)}deliver.test.js</div>
        <div class="rule" style="top:202px;width:100%;height:2px"></div>""",
    )
    yield (
        "social-preview",
        1280,
        640,
        f"""
        {wordmark(64, 40, 40, 34)}
        <div class="secondary" style="top:44px;right:64px;font:24px/32px Sans">Sample</div>
        <div style="left:64px;top:102px;font:600 84px/92px Sans;letter-spacing:-2px">A’s fix. B’s test.</div>
        <div class="secondary" style="left:68px;top:204px;font:32px/40px Sans">Compare agent patches one file at a time.</div>
        <div class="sheet" style="left:64px;top:276px;width:1152px;height:312px"></div>
        <div class="rule" style="left:496px;top:276px;width:2px;height:312px"></div>
        {files()}
        <div style="left:528px;top:336px;font:600 24px/32px Mono">deliver.js · alternatives</div>
        {excerpts(lines)}""",
    )
    yield (
        "social-preview-zh-square",
        1080,
        1080,
        f"""
        {wordmark(72, 64, 48, 40)}
        <div class="zh secondary" style="top:68px;right:72px;font-size:28px;line-height:40px">示例</div>
        <div class="zh" style="left:72px;top:172px;font-weight:600;font-size:86px;line-height:106px">实现选 A，测试选 B</div>
        <div class="zh secondary" style="left:72px;top:298px;font-size:42px;line-height:58px">两份补丁，逐个文件挑。</div>
        <div class="sheet" style="left:72px;top:406px;width:936px;height:568px"></div>
        <div style="left:112px;top:446px;font:600 36px/48px Mono">deliver.js</div>
        {excerpts(lines, square=True)}
        <div class="rule" style="left:112px;top:718px;width:856px;height:2px"></div>
        {files(square=True)}""",
    )


def render_cards(page, work, lines):
    fonts = ""
    for family in ("Sans", "Mono"):
        for weight in (400, 600):
            (path,) = (ROOT / "dist/assets").glob(
                f"ibm-plex-{family.lower()}-latin-{weight}-*.woff2"
            )
            fonts += f"@font-face{{font-family:{family};font-weight:{weight};src:url('{path.as_uri()}')}}"
    for name, width, height, body in artboards(lines):
        html = work / f"{name}.html"
        sheet = f"<!doctype html><meta charset=utf-8><style>{fonts}{STYLE}</style>{body}"
        html.write_text(re.sub(r"(\d+)px", lambda m: f"{int(m[1]) / 2:g}px", sheet))
        page.open(html.as_uri(), width // 2, height // 2)
        page.settle(".file")
        assert page.js("""[...document.fonts].every(f => f.status !== 'error') &&
            document.images[0].naturalWidth > 0 && document.body.scrollWidth <= innerWidth &&
            [...document.querySelectorAll('div')].every(e => e.getBoundingClientRect().bottom <= innerHeight)""")
        if name == "social-preview":
            assert page.js("""[...document.querySelectorAll('.file')].every(e => e.getBoundingClientRect().right <= 236)
                && [...document.querySelectorAll('.code')].every(e => e.getBoundingClientRect().right <= 592)""")
        image = page.capture()
        if name == "banner":
            banner = Image.new("RGB", (2400, 960))
            banner.paste(image)
            banner.paste(Image.open(work / "compare.png").crop((0, 104, 2400, 860)), (0, 204))
            image = banner
        image.save(work / f"{name}.png", optimize=True)
        image.resize((320, round(320 * image.height / width)), Image.Resampling.LANCZOS).save(
            QA / f"{name}-320.png"
        )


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


def main():
    subprocess.run(["pnpm", "web:build"], cwd=ROOT, check=True)
    QA.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        with browser(work) as (page, base):
            lines = walkthrough(page, base, work)
            qa_views(page, base)
            render_cards(page, work, lines)
            check_chart(page)
        for name, size, limit in [
            ("compare", (2400, 1600), 1024),
            ("review", (2400, 1600), 1024),
            ("banner", (2400, 960), 700),
            ("social-preview", (1280, 640), 350),
            ("social-preview-zh-square", (1080, 1080), 350),
        ]:
            path = work / f"{name}.png"
            assert Image.open(path).size == size and path.stat().st_size <= limit * 1024, path
            print(name, size, path.stat().st_size, "bytes")
        for path in work.glob("*.png"):
            shutil.copyfile(path, ASSETS / path.name)


if __name__ == "__main__":
    main()
