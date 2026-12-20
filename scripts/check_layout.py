# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow==11.3.0", "websocket-client==1.8.0"]
# ///
"""Viewport checks of the built sample in headless Chrome.

Run `pnpm web:build`, then `uv run scripts/check_layout.py`. It measures real
DOM rectangles at 1200x800 and 390x844 and exits non-zero on the first failure.
"""

import importlib.util
import json
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("assets", ROOT / "scripts/render_oss_assets.py")
assets = importlib.util.module_from_spec(spec)
spec.loader.exec_module(assets)

VIEWPORTS = ((1200, 800), (390, 844))
STATES = ("draft", "ready", "applied")

MEASURE = r"""() => {
  const rect = el => { const r = el.getBoundingClientRect();
    return {x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom}; };
  const sheet = document.querySelector('.rw-task-sheet');
  const card = document.querySelector('.rw-card');
  const shown = el => el.offsetWidth > 0 && el.offsetHeight > 0;
  const buttons = [...sheet.querySelectorAll(
    '.rw-card-actions button, .rw-task-actions button')].filter(shown);
  // Controls keep their own styling. Surfaces (sheet, card, steps, facts) stay flat.
  const control = 'button, textarea, input, select, kbd, [role=button]';
  const shadows = [sheet, ...sheet.querySelectorAll('*')]
    .filter(el => !el.closest(control))
    .map(el => getComputedStyle(el).boxShadow)
    .filter(value => value && value !== 'none');
  // An accent stripe is an inset layer moved 2 px or more with no blur.
  const stripes = [...document.querySelectorAll('*')].flatMap(el =>
    getComputedStyle(el).boxShadow.split(/,(?![^(]*\))/).filter(layer => {
      if (!layer.includes('inset')) return false;
      const [x, y, blur] = (layer.replace(/rgba?\([^)]*\)/, '').match(/-?[\d.]+px/g) || [])
        .map(parseFloat);
      return blur === 0 && (Math.abs(x) >= 2 || Math.abs(y) >= 2);
    }));
  const icon = document.querySelector('.rw-card-icon');
  return {
    state: sheet.dataset.state,
    scroll: [document.scrollingElement.scrollHeight, document.scrollingElement.scrollWidth],
    canvas: (() => { const c = document.querySelector('.rw-workbench');
      return c ? [c.scrollHeight, c.clientHeight] : null; })(),
    sheet: rect(sheet),
    card: card && rect(card),
    buttons: buttons.map(b => ({label: b.innerText.trim(), ...rect(b)})),
    primary: sheet.querySelectorAll('[data-primary]').length,
    shadows,
    stripes,
    iconColor: icon && getComputedStyle(icon).color,
    foreground: getComputedStyle(document.querySelector('.rw-goal-text, .rw-goal') || sheet).color,
    text: document.body.innerText,
    logs: document.querySelectorAll('[role=log]').length,
    xterm: document.querySelectorAll('.xterm').length +
      performance.getEntriesByType('resource').filter(r => /xterm/i.test(r.name)).length,
    viewport: [innerWidth, innerHeight],
  };
}"""

TERMINAL = """() => {
  const panel = document.querySelector('.rw-term');
  const center = document.querySelector('.rw-center');
  if (!panel) return null;
  const r = panel.getBoundingClientRect(), c = center.getBoundingClientRect();
  return {h: r.height, y: r.y, b: r.bottom, center: c.height, bottom: c.bottom,
    text: panel.innerText,
    separator: !!panel.querySelector('[role=separator]'),
    xterm: document.querySelectorAll('.xterm').length +
      performance.getEntriesByType('resource').filter(r => /xterm/i.test(r.name)).length};
}"""

failures = []


def check(ok, message):
    if not ok:
        failures.append(message)
    return ok


def inside(box, width, height):
    return box["x"] >= -0.5 and box["y"] >= -0.5 and box["r"] <= width + 0.5 and box["b"] <= height + 0.5


def measure(page, base, state, width, height):
    page.open(f"{base}/?demo=1&state={state}", width, height)
    assets.wait_for(lambda: page.js("!!document.querySelector('.rw-task-sheet')"))
    page.js("document.fonts.ready.then(() => true)")
    time.sleep(0.3)
    return page.js(f"({MEASURE})()")


def main():
    rows = []
    with tempfile.TemporaryDirectory() as work, assets.browser(Path(work)) as (page, base):
        for width, height in VIEWPORTS:
            for state in STATES:
                m = measure(page, base, state, width, height)
                tag = f"{width}x{height} {state}"
                check(m["state"].lower() == state, f"{tag}: sheet state is {m['state']}")
                check(m["primary"] == 1, f"{tag}: {m['primary']} primary buttons")
                check(m["logs"] == 0, f"{tag}: a chat log is present")
                check(m["xterm"] == 0, f"{tag}: xterm loaded in the browser sample")
                check("Sample · recorded" in m["text"].replace("\n", ""), f"{tag}: no sample chip")
                check(not m["stripes"], f"{tag}: inset accent stripe: {m['stripes']}")
                check(not m["shadows"], f"{tag}: a sheet surface has a shadow: {m['shadows']}")
                check(
                    m["scroll"][0] <= height and m["scroll"][1] <= width,
                    f"{tag}: the page scrolls ({m['scroll']})",
                )
                for word in ("Compare", "Patch Arena", "Format", "Attach", "Turns", "Auto-verify"):
                    check(word not in m["text"], f"{tag}: the word {word!r} is on screen")
                if state != "draft":
                    check(m["card"] is not None, f"{tag}: no outcome card")
                    check(inside(m["card"], width, height), f"{tag}: card leaves the viewport {m['card']}")
                    # The sample only replays a recording, so the icon keeps the text colour.
                    check(
                        m["iconColor"] is not None and "16, 185" not in m["iconColor"],
                        f"{tag}: card icon is {m['iconColor']}",
                    )
                check(m["buttons"], f"{tag}: no buttons")
                for b in m["buttons"]:
                    check(inside(b, width, height), f"{tag}: button {b['label']!r} leaves the viewport")
                    if width < 760:
                        check(b["h"] >= 44, f"{tag}: button {b['label']!r} is {b['h']:.0f}px high")
                rows.append((tag, m["card"], [(b["label"], round(b["h"])) for b in m["buttons"]]))

            # The terminal frame: docked on wide windows, a 60% bottom sheet on narrow ones.
            measure(page, base, "ready", width, height)
            check(page.js(f"({TERMINAL})()") is None, f"{width}x{height}: terminal is open by default")
            page.js("document.querySelector('.rw-term-toggle').click()")
            assets.wait_for(lambda: page.js(f"({TERMINAL})()"))
            time.sleep(0.2)
            term = page.js(f"({TERMINAL})()")
            tag = f"{width}x{height} terminal"
            check(term["separator"], f"{tag}: no splitter")
            check("The terminal runs in the desktop app." in term["text"], f"{tag}: no desktop note")
            check(term["xterm"] == 0, f"{tag}: xterm loaded")
            check(abs(term["b"] - term["bottom"]) <= 1, f"{tag}: not docked to the bottom")
            if width < 760:
                share = term["h"] / term["center"]
                check(abs(share - 0.6) <= 0.01, f"{tag}: bottom sheet is {share:.2%} of the center")
            else:
                check(abs(term["h"] - 260) <= 1, f"{tag}: height is {term['h']}")
            rows.append((tag, {"h": round(term["h"], 1), "center": round(term["center"], 1)}, []))

    for tag, box, buttons in rows:
        size = (
            f"card x {box['x']:.0f}-{box['r']:.0f} y {box['y']:.0f}-{box['b']:.0f}"
            if box and "r" in box
            else json.dumps(box)
        )
        print(f"{tag}: {size} {buttons if buttons else ''}".rstrip())
    if failures:
        print("\n".join("FAIL " + f for f in failures))
        sys.exit(1)
    print(f"layout ok: {len(rows)} screens")


if __name__ == "__main__":
    main()
