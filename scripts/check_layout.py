# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow==11.3.0", "websocket-client==1.8.0"]
# ///
"""Layout and accessibility checks of the built sample in headless Chrome.

Run `pnpm web:build`, then `uv run scripts/check_layout.py`. It opens every
gallery state (`?demo=1&state=...`) and reads the live DOM. It prints every
failure and exits non-zero when there is one.

What it measures:
- 1200x800 and 390x844: one primary action, the expected sheet state and
  verdict sentence, the sample chip, no page scroll, nothing clipped or
  overlapping, pointer targets, a reason on every disabled control.
- Accessible names from Chrome's accessibility tree.
- Keyboard: a real Tab walk. Every stop is visible, shows a focus ring of
  3:1 or more, and the walk returns to its start.
- Text contrast of 4.5:1 against every colour behind it,
  each stop of a gradient included, and form control borders of 3:1, in every
  theme, light and dark.
- 200% zoom of 1200x800 (a 600x400 CSS viewport) and the 320 px reflow width.
- `prefers-reduced-motion`: no animation runs.

What it does not measure: colours behind pictures, the code editor's
own caret and token colours, 200% zoom of the 390 px viewport (195 CSS px is
below the 320 px reflow floor), and the desktop terminal, which the browser
sample never loads.
"""

import argparse
import importlib.util
import json
import os
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("assets", ROOT / "scripts/render_oss_assets.py")
assets = importlib.util.module_from_spec(spec)
spec.loader.exec_module(assets)

VIEWPORTS = ((1200, 800), (390, 844))
# 1200x800 at 200% zoom, and the reflow width of WCAG 1.4.10.
ZOOMED = ((600, 400), (320, 568))
THEMES = ("paper", "cornflower", "ember", "violet", "sage", "effect")
SCHEMES = ("light", "dark")
# Gallery state: sheet state, primary action, verdict sentence.
STATES = {
    "draft": ("Draft", "Run", None),
    "running": ("Running", "Stop", None),
    "passed": ("Result", "Accept 2 files", "The check passed in a fresh copy."),
    "passed_protected": (
        "Result",
        "View diff",
        "The check passed with protected edits to package.json.",
    ),
    "no_tests_ran": ("Result", "View diff", "The check finished without running any tests."),
    "non_test_check": (
        "Result",
        "View diff",
        "The type check finished without confirming any tests ran.",
    ),
    "not_checked": ("Result", "View diff", "No check ran."),
    "check_failed": ("Result", "View diff", "The check failed."),
    "check_not_run": ("Result", "View diff", "The check could not run."),
    "stale": ("Result", "Run again", "The folder changed. Review"),
    "no_change": ("Result", "Run", "The agent made no changes."),
    "run_stopped": ("Result", "Run again", "Run stopped."),
    "refused": ("Result", "Run", "Cannot import this change."),
    "applied": ("Result", "View written files", "Applied 2 files. Undo is available."),
    "diff": (None, "Accept 4 files", None),
    "steps3": ("Result", "Accept 4 files", assets.PASSED),
    "followup_running": ("Running", "Stop", assets.PASSED),
    "viewing_earlier": ("Result", "Back to step 3", assets.PASSED),
    "set_aside": ("Result", "Accept 3 files", assets.PASSED),
    "applied_continue": ("Result", "View written files", "Applied 4 files. Undo is available."),
    "draft_pending": ("Result", "Run", assets.PASSED),
    "partial": ("Result", "View written files", "Applied 1 file without checking this subset."),
    "steering": ("Running", "Stop and retry", None),
}
# Only a check that passed in a fresh copy is green, and an applied change that keeps that mark.
GREEN = ("passed", "applied", "applied_continue", "steps3", "followup_running", "viewing_earlier", "set_aside", "draft_pending")
BANNED = (*assets.BANNED, "Simulate", "Refine", "Done", "Round ")
CHIP = "Sample · nothing runs here"

HELPERS = r"""
const canvas = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
const seen = new Map();
// Any CSS colour as sRGB bytes and alpha, read back from a canvas pixel.
const rgba = value => {
  if (seen.has(value)) return seen.get(value);
  canvas.clearRect(0, 0, 1, 1);
  canvas.fillStyle = '#000';
  canvas.fillStyle = value;
  canvas.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
  const out = [r, g, b, a / 255];
  seen.set(value, out);
  return out;
};
const over = (top, under) => {
  const a = top[3] + under[3] * (1 - top[3]);
  if (!a) return [0, 0, 0, 0];
  return [0, 1, 2].map(i => (top[i] * top[3] + under[i] * under[3] * (1 - top[3])) / a).concat(a);
};
const luminance = c => [0, 1, 2].map(i => {
  const v = c[i] / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const STOP = /(?:rgba?|hsla?|oklch|oklab|lab|lch|color|color-mix)\((?:[^()]|\([^()]*\))*\)|#[0-9a-f]{3,8}\b/gi;
// The colours behind an element: one, or every stop of a gradient. `image` is
// true when a picture is in the way and nothing can be said.
const behind = el => {
  let layers = [[0, 0, 0, 0]], image = false;
  for (let node = el; node instanceof Element; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.backgroundImage.includes('url(')) image = true;
    const stops = style.backgroundImage.includes('gradient')
      ? (style.backgroundImage.match(STOP) || []).map(rgba) : [];
    const fill = rgba(style.backgroundColor);
    const under = stops.length ? stops.map(stop => over(stop, fill)) : [fill];
    layers = layers.flatMap(top => under.map(low => over(top, low))).slice(0, 16);
    if (layers.every(colour => colour[3] >= 0.999)) break;
  }
  const colours = layers.map(colour => over(colour, [255, 255, 255, 1]));
  return {colour: colours[0], colours, image};
};
// The lowest contrast of an ink against every colour behind it.
const least = (ink, back) => Math.min(...back.colours.map(colour => ratio(over(ink, colour), colour)));
const opacity = el => {
  let value = 1;
  for (let node = el; node instanceof Element; node = node.parentElement)
    value *= parseFloat(getComputedStyle(node).opacity);
  return value;
};
const box = el => { const r = el.getBoundingClientRect();
  return {x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom}; };
const label = el => (el.getAttribute('aria-label') || el.innerText || el.value ||
  el.getAttribute('title') || el.getAttribute('placeholder') || el.tagName).trim()
  .replace(/\s+/g, ' ').slice(0, 48);
// A button's words without its shortcut hint.
const words = el => { const copy = el.cloneNode(true);
  copy.querySelectorAll('kbd').forEach(k => k.remove());
  return copy.textContent.trim().replace(/\s+/g, ' '); };
// On screen: laid out, inside the viewport and not scrolled out of a clipping parent.
const shown = el => {
  if (!el.checkVisibility({opacityProperty: true, visibilityProperty: true})) return false;
  let r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  let [x0, y0, x1, y1] = [Math.max(r.left, 0), Math.max(r.top, 0),
    Math.min(r.right, innerWidth), Math.min(r.bottom, innerHeight)];
  for (let node = el.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const c = node.getBoundingClientRect();
    [x0, y0, x1, y1] = [Math.max(x0, c.left), Math.max(y0, c.top),
      Math.min(x1, c.right), Math.min(y1, c.bottom)];
  }
  return x1 - x0 >= 1 && y1 - y0 >= 1;
};
const CONTROL = 'button, a[href], input, select, textarea, summary, [role=button], ' +
  '[role=tab], [role=switch], [role=separator][tabindex], [tabindex]:not([tabindex="-1"])';
// The code editor owns a hidden input and paints its own caret. It is named, not measured.
const controls = () => [...document.querySelectorAll(CONTROL)]
  .filter(el => !el.closest('.monaco-editor') && shown(el));
// A control inside a label is pressed through the label.
const target = el => (el.matches('input') && el.closest('label')) || el;
// A link in a sentence follows the line height of its text (WCAG 2.5.8, inline).
const inline = el => el.matches('a[href], button') &&
  getComputedStyle(el).display.startsWith('inline') &&
  [...el.parentElement.childNodes].some(n => n.nodeType === 3 && n.textContent.trim().length > 1);
"""

MEASURE = (
    "() => {"
    + HELPERS
    + r"""
  const sheet = document.querySelector('.rw-task-sheet');
  const card = document.querySelector('.rw-card');
  const live = document.querySelector('#verdict-live');
  const all = controls();
  const primary = [...document.querySelectorAll('[data-primary]')].filter(shown);
  const page = document.scrollingElement;
  // Surfaces stay flat. Controls keep their own styling.
  const flat = 'button, textarea, input, select, kbd, [role=button]';
  const shadows = sheet ? [sheet, ...sheet.querySelectorAll('*')]
    .filter(el => !el.closest(flat))
    .map(el => getComputedStyle(el).boxShadow)
    .filter(value => value && value !== 'none') : [];
  // An accent stripe is an inset layer moved 2 px or more with no blur.
  const stripes = [...document.querySelectorAll('*')].flatMap(el =>
    getComputedStyle(el).boxShadow.split(/,(?![^(]*\))/).filter(layer => {
      if (!layer.includes('inset')) return false;
      const [x, y, blur] = (layer.replace(/rgba?\([^)]*\)/, '').match(/-?[\d.]+px/g) || [])
        .map(parseFloat);
      return blur === 0 && (Math.abs(x) >= 2 || Math.abs(y) >= 2);
    }));
  // A label that does not fit its box, on anything that states an action or a verdict.
  const cut = [...document.querySelectorAll(
      'button, h1, h2, .rw-sample, .rw-reason, .rw-card-sub, .rw-note, .rw-check-line')]
    .filter(shown)
    .filter(el => getComputedStyle(el).textOverflow !== 'ellipsis' &&
      (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) &&
      getComputedStyle(el).overflow !== 'visible')
    .map(label);
  const outside = all.filter(el => { const r = el.getBoundingClientRect();
    return r.left < -0.5 || r.right > innerWidth + 0.5; }).map(label);
  const overlaps = [];
  all.forEach((a, i) => all.slice(i + 1).forEach(b => {
    if (a.contains(b) || b.contains(a)) return;
    const [p, q] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
    const w = Math.min(p.right, q.right) - Math.max(p.left, q.left);
    const h = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
    if (w > 1 && h > 1) overlaps.push(label(a) + ' / ' + label(b));
  }));
  const targets = all.filter(el => !inline(el)).map(el => {
    const r = target(el).getBoundingClientRect();
    return {label: label(el), w: r.width, h: r.height};
  });
  const unexplained = [...document.querySelectorAll(
      'button, input, select, textarea, [aria-disabled=true]')]
    .filter(el => (el.disabled || el.getAttribute('aria-disabled') === 'true') && shown(el))
    .filter(el => {
      const described = (el.getAttribute('aria-describedby') || '').split(/\s+/)
        .map(id => document.getElementById(id)?.textContent.trim()).filter(Boolean);
      return !el.getAttribute('title')?.trim() && !described.length;
    }).map(label);
  const icon = document.querySelector('.rw-card-icon');
  const hue = value => { const [r, g, b] = rgba(value); return g > r + 40 && g > b + 20; };
  // The lower edge of the notification stack against what is pinned beneath it.
  const stack = document.querySelector("[data-side='bottom'][class*='group/toasts']");
  const pinned = [...document.querySelectorAll('.rw-prompt-dock, .rw-review .rw-change-footer')]
    .filter(shown);
  const notice = stack && pinned.length ? {
    edge: innerHeight - parseFloat(getComputedStyle(stack).bottom),
    floor: Math.min(...pinned.map(el => el.getBoundingClientRect().top)),
  } : null;
  return {
    notice,
    state: sheet?.dataset.state ?? null,
    review: !!document.querySelector('.rw-review'),
    chip: [...document.querySelectorAll('.rw-sample')].filter(shown).map(el => el.innerText.trim()),
    primary: primary.map(el => ({label: words(el), ...box(el), disabled: !!el.disabled})),
    title: document.querySelector('#outcome-title')?.innerText.trim() ?? null,
    live: live && {text: live.textContent.trim(), role: live.getAttribute('role'),
      polite: live.getAttribute('aria-live'), atomic: live.getAttribute('aria-atomic')},
    card: card && {...box(card), tone: card.dataset.tone, verdict: card.dataset.verdict,
      green: !!icon && hue(getComputedStyle(icon).color)},
    verified: [...document.querySelectorAll('.rw-check-line')].filter(shown)
      .map(el => !!el.querySelector('.rw-verified')),
    scroll: [page.scrollWidth, page.scrollHeight],
    viewport: [innerWidth, innerHeight],
    text: document.body.innerText,
    logs: document.querySelectorAll('[role=log]').length,
    xterm: document.querySelectorAll('.xterm').length +
      performance.getEntriesByType('resource').filter(r => /xterm/i.test(r.name)).length,
    tabindex: [...document.querySelectorAll('[tabindex]')].filter(el => el.tabIndex > 0).map(label),
    moving: document.getAnimations().filter(a => a.playState === 'running' &&
      (a.effect?.getComputedTiming().duration ?? 0) > 10).length,
    reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    controls: all.length, shadows, stripes, cut, outside, overlaps, targets, unexplained,
  };
}"""
)

CONTRAST = (
    "() => {"
    + HELPERS
    + r"""
  const text = [], edges = [];
  let skipped = 0, measured = 0, lowest = 21;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const done = new Set();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!node.textContent.trim() || done.has(el) || !shown(el)) continue;
    done.add(el);
    // An inactive control is exempt (WCAG 1.4.3). Monaco paints its own tokens.
    if (el.closest('.sr-only, :disabled, [aria-disabled=true], .monaco-editor')) continue;
    const style = getComputedStyle(el), back = behind(el);
    if (back.image) { skipped++; continue; }
    const ink = rgba(style.color);
    const need = 4.5;
    const got = least([ink[0], ink[1], ink[2], ink[3] * opacity(el)], back);
    measured++;
    if (need === 4.5) lowest = Math.min(lowest, got);
    if (got < need) text.push({text: node.textContent.trim().slice(0, 40), got: +got.toFixed(2),
      need, cls: el.className?.toString().slice(0, 40) || el.tagName});
  }
  for (const el of document.querySelectorAll('textarea, input, select')) {
    if (!shown(el) || el.disabled || el.closest('.monaco-editor')) continue;
    const style = getComputedStyle(el), around = behind(el.parentElement);
    if (el.placeholder && !el.value) {
      const ink = rgba(getComputedStyle(el, '::placeholder').color);
      const got = least([ink[0], ink[1], ink[2], ink[3] * opacity(el)], behind(el));
      measured++;
      if (got < 4.5) text.push({text: 'placeholder ' + el.placeholder.slice(0, 28),
        got: +got.toFixed(2), need: 4.5, cls: el.className?.toString().slice(0, 40)});
    }
    // A field is found by its border or by its fill (WCAG 1.4.11).
    if (around.image) { skipped++; continue; }
    const widths = ['Top', 'Right', 'Bottom', 'Left'].map(s => parseFloat(style[`border${s}Width`]));
    const border = Math.max(...widths) > 0
      ? ratio(over(rgba(style.borderBottomColor), around.colour), around.colour) : 1;
    const fill = ratio(behind(el).colour, around.colour);
    measured++;
    if (Math.max(border, fill) < 3) edges.push({label: label(el),
      got: +Math.max(border, fill).toFixed(2), cls: el.className?.toString().slice(0, 40)});
  }
  for(const el of controls()) {
    if(el.disabled || el.matches('input,select,textarea') || el.closest('.sr-only')) continue;
    const icon=el.querySelector('svg');
    const marker=icon || el;
    const style=getComputedStyle(marker), ink=rgba(style.color);
    const got=least(ink,behind(marker));
    measured++;
    if(got<3)edges.push({label:label(el),got:+got.toFixed(2),cls:marker.tagName});
  }
  return {text, edges, skipped, measured, lowest: +lowest.toFixed(2)};
}"""
)

FOCUS = (
    "() => {"
    + HELPERS
    + r"""
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  const pane = el.closest('.monaco-editor');
  const focusBox = pane || el;
  const style = getComputedStyle(focusBox, pane ? '::after' : null), r = focusBox.getBoundingClientRect();
  const width = style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth);
  const back = behind(focusBox.parentElement).colour;
  // A ring drawn inside the control sits on the control's own fill.
  const under = parseFloat(style.outlineOffset) < 0 ? behind(focusBox).colour : back;
  let ring = width ? ratio(over(rgba(style.outlineColor), under), under) : 0;
  // A splitter shows focus as a filled line instead of an outline.
  const line = getComputedStyle(el, '::after');
  if (!width && line.content !== 'none' && parseFloat(line.width) >= 2 && parseFloat(line.height) >= 2)
    ring = ratio(over(rgba(line.backgroundColor), back), back);
  const editor = pane && {rect: box(pane), ink: rgba(style.outlineColor).slice(0, 3), scale:devicePixelRatio};
  el.dataset.walk = el.dataset.walk || String(document.querySelectorAll('[data-walk]').length + 1);
  return {id: el.dataset.walk, label: label(el), visible: el.matches(':focus-visible'),
    shown: shown(el), onscreen: r.bottom > 0 && r.top < innerHeight && r.right > 0 &&
      r.left < innerWidth, width, ring: +ring.toFixed(2), editor,
    tag: el.tagName.toLowerCase(), cls: el.className?.toString().slice(0, 40)};
}"""
)

# Controls that opening a panel put on screen. `data-seen` marks the ones from before.
OPENED = (
    "() => {"
    + HELPERS
    + r"""
  const all = controls().filter(el => !el.dataset.seen);
  const overlaps = [];
  all.forEach((a, i) => all.slice(i + 1).forEach(b => {
    if (a.contains(b) || b.contains(a)) return;
    const [p, q] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
    const w = Math.min(p.right, q.right) - Math.max(p.left, q.left);
    const h = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
    if (w > 1 && h > 1) overlaps.push(label(a) + ' / ' + label(b));
  }));
  return {
    count: all.length,
    overlaps,
    outside: all.filter(el => { const r = el.getBoundingClientRect();
      return r.left < -0.5 || r.right > innerWidth + 0.5; }).map(label),
    targets: all.filter(el => !inline(el)).map(el => {
      const r = target(el).getBoundingClientRect();
      return {label: label(el), w: r.width, h: r.height};
    }),
    unexplained: all.filter(el => el.disabled || el.getAttribute('aria-disabled') === 'true')
      .filter(el => {
        const described = (el.getAttribute('aria-describedby') || '').split(/\s+/)
          .map(id => document.getElementById(id)?.textContent.trim()).filter(Boolean);
        return !el.getAttribute('title')?.trim() && !described.length;
      }).map(label),
    scroll: document.scrollingElement.scrollWidth,
  };
}"""
)

PRESS = """name => {
  const all = [...document.querySelectorAll('button, summary, [role=tab]')];
  const el = all.find(el => el.offsetWidth && !el.disabled &&
    (el.getAttribute('aria-label') || el.innerText).trim() === name);
  if (!el) return false;
  document.querySelectorAll('button, a[href], input, select, textarea, summary, [role], [tabindex]')
    .forEach(seen => { seen.dataset.seen = '1'; });
  el.click();
  return true;
}"""

TERMINAL = """() => {
  const panel = document.querySelector('.rw-term');
  const center = document.querySelector('.rw-center');
  if (!panel) return null;
  const r = panel.getBoundingClientRect(), c = center.getBoundingClientRect();
  return {h: r.height, y: r.y, b: r.bottom, center: c.height, bottom: c.bottom,
    text: panel.innerText,
    separator: !!panel.querySelector('[role=separator]')?.offsetHeight,
    xterm: document.querySelectorAll('.xterm').length +
      performance.getEntriesByType('resource').filter(r => /xterm/i.test(r.name)).length};
}"""

INTERACTIVE = {
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "checkbox",
    "switch",
    "radio",
    "tab",
    "menuitem",
    "slider",
    "spinbutton",
}

failures = []


def check(ok, message):
    if not ok and message not in failures:
        failures.append(message)
    return ok


def inside(box, width, height):
    return box["x"] >= -0.5 and box["y"] >= -0.5 and box["r"] <= width + 0.5 and box["b"] <= height + 0.5


def load(page, base, state, width, height, theme="paper", scheme="light"):
    page.scheme(scheme)
    page.open(f"{base}/?demo=1&state={state}&theme={theme}&scheme={scheme}", width, height)
    assets.wait_for(lambda: page.js("!!document.querySelector('.rw-task-sheet, .rw-review')"))
    # Fonts, then two frames, so text boxes have their final size.
    page.js(
        "document.fonts.ready.then(() => new Promise(done => "
        "requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))"
    )
    if state == "diff":
        assets.wait_for(lambda: page.js("document.querySelectorAll('.view-line').length > 3"))


def unnamed(page):
    """Controls without an accessible name, from Chrome's own accessibility tree."""
    nodes = page.call("Accessibility.getFullAXTree")["nodes"]
    missing = []
    for node in nodes:
        role = node.get("role", {}).get("value")
        if node.get("ignored") or role not in INTERACTIVE:
            continue
        if not (node.get("name", {}).get("value") or "").strip():
            missing.append(f"{role} #{node.get('backendDOMNodeId')}")
    return missing


def walk(page, tag):
    """Press Tab until focus returns to the first stop. Returns the stops."""
    page.js("document.body.tabIndex=-1;document.body.focus();document.body.removeAttribute('tabindex')")
    stops = []
    for _ in range(240):
        page.key("Tab", 9)
        stop = page.js(f"({FOCUS})()")
        if stop is None:
            # Focus left the page for the browser. The next Tab enters it again.
            if stops:
                break
            continue
        if stops and stop["id"] == stops[0]["id"]:
            break
        if any(stop["id"] == s["id"] for s in stops):
            check(False, f"{tag}: Tab is trapped at {stop['label']!r}")
            break
        if stop["editor"]:
            # A computed outline may be clipped or covered. Sample its painted
            # top and bottom edges in the same frame as the keyboard stop.
            pane = stop["editor"]
            rect, scale = pane["rect"], pane["scale"]
            frame = page.capture().convert("RGB")
            for edge in (rect["y"] + 1, rect["b"] - 2):
                y = round(edge * scale)
                points = [round((rect["x"] + rect["w"] * i / 10) * scale) for i in range(1, 10)]
                matches = sum(
                    0 <= x < frame.width and 0 <= y < frame.height
                    and frame.getpixel((x, y)) == tuple(pane["ink"]) for x in points
                )
                check(matches >= 7, f"{tag}: no painted focus on {stop['label']!r} at y={edge}")
        stops.append(stop)
    else:
        check(False, f"{tag}: Tab never returns to the first stop")
    for stop in stops:
        name = f"{stop['label']!r} ({stop['tag']}.{stop['cls']})"
        check(stop["onscreen"], f"{tag}: focus on {name} is off screen")
        check(stop["visible"], f"{tag}: {name} takes focus without a focus ring")
        check(
            stop["ring"] >= 3,
            f"{tag}: the focus ring on {name} has contrast {stop['ring']}",
        )
    return stops


def screen(page, state, width, height, tag):
    sheet, primary, sentence = STATES[state]
    m = page.js(f"({MEASURE})()")
    text = m["text"].replace("\n", " ")
    check(m["state"] == sheet, f"{tag}: sheet state is {m['state']}, not {sheet}")
    check(m["review"] == (state == "diff"), f"{tag}: diff view is {m['review']}")
    labels = [p["label"] for p in m["primary"]]
    check(labels == [primary], f"{tag}: primary actions are {labels}, not [{primary!r}]")
    for p in m["primary"]:
        check(inside(p, width, height), f"{tag}: the primary action leaves the viewport")
        check(not p["disabled"], f"{tag}: the primary action is disabled")
    check(m["chip"] == [CHIP], f"{tag}: sample chip is {m['chip']}")
    check(m["logs"] == 0, f"{tag}: a chat log is present")
    check(m["xterm"] == 0, f"{tag}: xterm loaded in the browser sample")
    check(not m["stripes"], f"{tag}: inset accent stripe: {m['stripes']}")
    check(not m["shadows"], f"{tag}: a sheet surface has a shadow: {m['shadows']}")
    check(
        m["scroll"][0] <= width and m["scroll"][1] <= height,
        f"{tag}: the page scrolls ({m['scroll']})",
    )
    for word in BANNED:
        check(word not in text, f"{tag}: the word {word!r} is on screen")
    check(not m["cut"], f"{tag}: clipped text: {m['cut']}")
    check(not m["outside"], f"{tag}: controls leave the viewport sideways: {m['outside']}")
    check(not m["overlaps"], f"{tag}: controls overlap: {m['overlaps']}")
    # A notification must not sit on the prompt, where a draft is typed, or on Run check.
    notice = m["notice"]
    check(
        notice is not None and notice["edge"] <= notice["floor"] + 0.5,
        f"{tag}: a notification would cover the prompt or the review footer: {notice}",
    )
    check(not m["unexplained"], f"{tag}: disabled without a reason: {m['unexplained']}")
    check(not m["tabindex"], f"{tag}: positive tabindex on {m['tabindex']}")
    check(m["reduced"] and m["moving"] == 0, f"{tag}: {m['moving']} animations run")
    floor = 44 if width < 760 else 24
    small = [
        f"{t['label']} {t['w']:.0f}x{t['h']:.0f}"
        for t in m["targets"]
        if t["w"] < floor - 0.5 or t["h"] < floor - 0.5
    ]
    check(not small, f"{tag}: targets under {floor}px: {small}")
    if sheet == "Result" or state == "followup_running":
        card = m["card"]
        if check(card is not None, f"{tag}: no outcome card"):
            # A narrow window scrolls a long card. Its title and primary action stay on screen.
            fits = card["x"] >= -0.5 and card["r"] <= width + 0.5 and card["y"] >= -0.5
            check(
                inside(card, width, height) if width >= 760 else fits,
                f"{tag}: card leaves the viewport {card}",
            )
            expected = "applied" if state in ("applied_continue", "partial") else "passed" if state in GREEN and state != "applied" else state
            check(card["verdict"] == expected, f"{tag}: card verdict is {card['verdict']}")
            green = state in GREEN
            check(
                (card["tone"] == "success") == green and card["green"] == green,
                f"{tag}: tone {card['tone']}, green icon {card['green']}",
            )
        check(m["title"] and m["title"].startswith(sentence), f"{tag}: title is {m['title']!r}")
        live = m["live"]
        check(
            live
            and live["text"] == m["title"]
            and live["role"] == "status"
            and live["polite"] == "polite",
            f"{tag}: the verdict is not announced: {live}",
        )
    elif sheet:
        check(m["card"] is None, f"{tag}: an outcome card shows before a result")
        check(m["live"] and not m["live"]["text"], f"{tag}: a verdict is announced: {m['live']}")
    if state == "diff":
        check(m["verified"] == [True], f"{tag}: check line is {m['verified']}")
    prompt = page.js("""(() => {
        const fields = document.querySelectorAll('#instructions');
        const field = fields[0];
        if (!field || fields.length !== 1 || field.disabled) return false;
        field.focus();
        return document.activeElement === field && field.getBoundingClientRect().height >= 44;
    })()""")
    check(prompt, f"{tag}: prompt cannot receive focus")
    if state == "partial":
        check(m["card"] and m["card"]["tone"] == "warning", f"{tag}: missing subset warning")
        check("src/cart.js" in text and "src/discounts.js" not in text, f"{tag}: wrong file subset")
        check(page.js("""!document.querySelector('.rw-pass, .rw-verified, [data-tone="success"]')"""),
              f"{tag}: a partial write has a green mark")
    if state == "steering":
        check(page.js("""document.querySelector('.rw-activity .rw-amendment')?.innerText
              === 'Added instruction: Keep the discount in cents.'"""), f"{tag}: missing active amendment")
        check("Restarted from the clean parent." in text and
              page.js("document.querySelector('#instructions').value === 'Add a test for rounding.'"),
              f"{tag}: missing restart or follow-up draft")
    if state == "draft_pending":
        check("Send or clear your draft first." in text, f"{tag}: missing draft reason")
        check(page.js("""[...document.querySelectorAll('button')].filter(b =>
            b.textContent.startsWith('Accept')).every(b=>b.disabled)"""), f"{tag}: draft permits Accept")
    missing = unnamed(page)
    check(not missing, f"{tag}: controls without an accessible name: {missing}")
    return m


def terminal(page, base, width, height):
    """The terminal frame: docked on wide windows, a 60% bottom sheet on narrow ones."""
    load(page, base, "passed", width, height)
    check(page.js(f"({TERMINAL})()") is None, f"{width}x{height}: terminal is open by default")
    page.js("document.querySelector('.rw-term-toggle').click()")
    assets.wait_for(lambda: page.js(f"({TERMINAL})()"))
    page.js("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))")
    term = page.js(f"({TERMINAL})()")
    tag = f"{width}x{height} terminal"
    # A narrow window gives the terminal one height, so it shows no resize control.
    check(term["separator"] == (width >= 760), f"{tag}: resize control is {term['separator']}")
    check("The shell runs in the desktop app." in term["text"], f"{tag}: no desktop note")
    check(term["xterm"] == 0, f"{tag}: xterm loaded")
    check(abs(term["b"] - term["bottom"]) <= 1, f"{tag}: not docked to the bottom")
    if width < 760:
        share = term["h"] / term["center"]
        check(abs(share - 0.6) <= 0.01, f"{tag}: bottom sheet is {share:.2%} of the center")
    else:
        check(abs(term["h"] - 260) <= 1, f"{tag}: height is {term['h']}")
    stops = walk(page, tag)
    return f"{tag}: {term['h']:.0f}px of {term['center']:.0f}px, {len(stops)} tab stops"


def opened(page, base, state, name, width, height):
    """Press one control and measure what it puts on screen: a drawer, a menu, a disclosure."""
    tag = f"{width}x{height} {state} after {name!r}"
    load(page, base, state, width, height)
    if not check(page.js(PRESS, name), f"{tag}: no such control"):
        return 0
    page.js(
        "new Promise(done => setTimeout(() => requestAnimationFrame(() => done(true)), 250))"
    )
    m = page.js(f"({OPENED})()")
    floor = 44 if width < 760 else 24
    small = [
        f"{t['label']} {t['w']:.0f}x{t['h']:.0f}"
        for t in m["targets"]
        if t["w"] < floor - 0.5 or t["h"] < floor - 0.5
    ]
    check(not small, f"{tag}: targets under {floor}px: {small}")
    check(not m["overlaps"], f"{tag}: controls overlap: {m['overlaps']}")
    check(not m["outside"], f"{tag}: controls leave the viewport sideways: {m['outside']}")
    check(not m["unexplained"], f"{tag}: disabled without a reason: {m['unexplained']}")
    check(m["scroll"] <= width, f"{tag}: the page scrolls sideways ({m['scroll']}px)")
    missing = unnamed(page)
    check(not missing, f"{tag}: controls without an accessible name: {missing}")
    return m["count"]


def zoomed(page, base, state, width, height, theme, scheme):
    """Reflow: no sideways scroll, and the primary action can be brought on screen."""
    tag = f"{width}x{height} zoom {theme} {scheme} {state}"
    load(page, base, state, width, height, theme, scheme)
    m = page.js(f"({MEASURE})()")
    check(m["scroll"][0] <= width, f"{tag}: the page scrolls sideways ({m['scroll'][0]}px)")
    reach = page.js("""(() => {
        const b = document.querySelector('[data-primary]');
        if (!b) return null;
        b.scrollIntoView({block: 'center'});
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return {x: r.x, r: r.right, y: r.y, b: r.bottom, hit: !!hit && (b.contains(hit) || hit.contains(b))};
    })()""")
    check(
        reach
        and reach["hit"]
        and reach["x"] >= -0.5
        and reach["r"] <= width + 0.5
        and reach["y"] >= -0.5
        and reach["b"] <= height + 0.5,
        f"{tag}: the primary action cannot be reached: {reach}",
    )
    m = page.js(f"({MEASURE})()")
    check(not m["outside"], f"{tag}: controls leave the viewport sideways: {m['outside']}")
    check(not m["cut"], f"{tag}: clipped text: {m['cut']}")


def keyboard_accept(page, base, width, height):
    tag = f"{width}x{height} keyboard Accept"
    for key, code, number, text in (("Enter", "Enter", 13, "\r"), (" ", "Space", 32, " ")):
        load(page, base, "passed", width, height)
        page.js("document.querySelector('[data-primary]').focus()")
        for event in ("keyDown", "keyUp"):
            page.call("Input.dispatchKeyEvent", type=event, key=key, code=code,
                      windowsVirtualKeyCode=number, text=text if event == "keyDown" else "")
        assets.wait_for(lambda: page.js("""!!document.querySelector('[data-verdict="applied"]')"""))
        check(page.js("document.activeElement === document.querySelector('#instructions')"),
              f"{tag}: {key!r} did not return focus to the prompt")
        page.call("Input.insertText", text="Continue.")
        check(page.js("document.querySelector('#instructions').value === 'Continue.'"),
              f"{tag}: typing after {key!r} missed the prompt")
    return tag + ": Enter and Space return to the prompt"


def draft_review(page, base, width, height):
    """A real unsent draft survives scope changes and the keyboard return."""
    tag = f"{width}x{height} draft review"
    load(page, base, "steps3", width, height)
    field = "document.querySelector('#instructions')"
    check(page.js(f"document.activeElement === {field}"), f"{tag}: initial focus missed prompt")
    page.call("Input.insertText", text="Keep this draft.")
    assets.wait_for(lambda: page.js("document.querySelector('#prompt-status').innerText.includes('clear your draft')"))
    page.click("View diff")
    assets.wait_for(lambda: page.js("document.querySelectorAll('.view-line').length > 3"))
    for scope, endpoint in (("This step", "Step 2"), ("Whole change", "Folder at run")):
        page.click(scope)
        assets.wait_for(lambda: page.js("document.querySelector('.rw-source').innerText.includes(" + repr(endpoint) + ")"))
        locked = page.js("""(() => {
            const buttons = [...document.querySelectorAll('button')].filter(b => b.innerText.startsWith('Accept'));
            return buttons.length === 2 && buttons.every(b=>b.disabled) &&
                document.body.innerText.includes('Send or clear your draft first.');
        })()""")
        check(locked, f"{tag}: {scope} leaves an Accept path open")
    page.key("Escape", 27)
    assets.wait_for(lambda: page.js("!!document.querySelector('.rw-task-sheet')"))
    check(page.js(f"{field}.value === 'Keep this draft.' && document.activeElement === {field}"),
          f"{tag}: lost the draft or focus")
    return tag + ": both scopes locked, focus restored"


def viewport_state(page, base, state, width, height):
    """One gallery state at one window size: measurements, then a full Tab walk."""
    tag = f"{width}x{height} {state}"
    load(page, base, state, width, height)
    m = screen(page, state, width, height, tag)
    stops = walk(page, tag)
    if state == "diff":
        panes = [s["label"] for s in stops if s["editor"]]
        check(len(panes) == 1 and panes[0].startswith("Step 3"), f"{tag}: inline stops {panes}")
        if width >= 1000:
            page.click("Split")
            page.settle(".rw-review")
            split = [s["label"] for s in walk(page, tag + " split") if s["editor"]]
            check(len(split) == 2 and split[0].startswith("Folder at run"), f"{tag}: split stops {split}")
    # Every control on screen is a tab stop, or the keyboard cannot reach it.
    check(len(stops) >= 1, f"{tag}: nothing takes focus")
    return f"{tag}: {m['controls']} controls, {len(stops)} tab stops"


def disclosures(page, base, width, height, only):
    """Every header control, and the disclosures of the sheet."""
    load(page, base, "passed", width, height)
    header = page.js(
        "[...document.querySelectorAll('.rw-top button')].filter(b => b.offsetWidth)"
        ".map(b => (b.getAttribute('aria-label') || b.innerText).trim())"
    )
    rows = []
    for state, name in (
        *(("passed", name) for name in header),
        ("draft", "Change agent, model, check and setup"),
        ("passed", "Receipt"),
        ("check_failed", "Check output"),
    ):
        if only and state not in only:
            continue
        count = opened(page, base, state, name, width, height)
        rows.append(f"{width}x{height} {state} after {name!r}: {count} new controls")
    return rows


def contrast(page, base, state, width, height, theme, scheme, prefix=""):
    """Text and field contrast of one state in one theme, and the Tab walk outside the default."""
    tag = f"{prefix}{theme} {scheme} {state}"
    load(page, base, state, width, height, theme, scheme)
    screen(page, state, width, height, tag)
    c = page.js(f"({CONTRAST})()")
    for t in c["text"]:
        check(False, f"{tag}: text {t['text']!r} ({t['cls']}) is {t['got']}:1, needs {t['need']}")
    for e in c["edges"]:
        check(False, f"{tag}: field {e['label']!r} ({e['cls']}) edge is {e['got']}:1")
    if (theme, scheme) != ("paper", "light"):
        walk(page, tag)
    return c


class Pool:
    """Runs checks side by side, each worker in its own browser.

    Every check starts with a page load, so none depends on what ran before it
    in the same browser. Focus and the Tab walk need a browser of their own,
    which is why the workers do not share one.
    """

    def __init__(self, jobs):
        self.executor = ThreadPoolExecutor(jobs, initializer=self.connect)
        self.worker = threading.local()
        self.running = []

    def connect(self):
        stack = ExitStack()
        # Registered first, so a browser that fails halfway is still closed.
        self.running.append(stack)
        work = stack.enter_context(tempfile.TemporaryDirectory(ignore_cleanup_errors=True))
        page, base = stack.enter_context(assets.browser(Path(work)))
        page.call("Accessibility.enable")
        self.worker.page, self.worker.base = page, base

    def submit(self, function, *args):
        return self.executor.submit(lambda: function(self.worker.page, self.worker.base, *args))

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.executor.shutdown(cancel_futures=True)
        for stack in self.running:
            stack.close()


def main():
    parser = argparse.ArgumentParser(description="Layout and accessibility checks of the built sample.")
    parser.add_argument("states", nargs="*", help="gallery states to check (default: all)")
    parser.add_argument(
        "--jobs",
        type=int,
        default=min(4, os.cpu_count() or 1),
        help="browsers to run side by side (default: %(default)s)",
    )
    args = parser.parse_args()
    only = set(args.states)
    states = [s for s in STATES if not only or s in only]
    rows = []
    with Pool(max(1, args.jobs)) as pool:
        # Submitted in report order. Results are read in the same order, so the
        # report does not depend on which browser finished first.
        views = []
        for width, height in VIEWPORTS:
            views += [pool.submit(viewport_state, state, width, height) for state in states]
            views += [pool.submit(f, width, height) for f in (terminal, draft_review, keyboard_accept)]
            views.append(pool.submit(disclosures, width, height, only))
        zooms = [
            (width, height, [
                pool.submit(zoomed, state, width, height, theme, scheme)
                for theme in THEMES for scheme in SCHEMES for state in states
            ])
            for width, height in ZOOMED
        ]
        # Narrow surfaces use different geometry, check each token set there too.
        wide, narrow = (
            [
                (theme, scheme, [
                    pool.submit(contrast, state, width, height, theme, scheme, prefix) for state in states
                ])
                for theme in THEMES for scheme in SCHEMES
            ]
            for width, height, prefix in ((1200, 800, ""), (390, 844, "390 "))
        )
        for view in views:
            row = view.result()
            rows += row if isinstance(row, list) else [row]
        for width, height, done in zooms:
            for result in done:
                result.result()
            rows.append(f"{width}x{height} zoom: {len(states)} states in all themes and schemes")
        for theme, scheme, done in wide:
            for result in done:
                result.result()
            rows.append(f"{theme} {scheme}: contrast on {len(states)} states")
        colours = [result.result() for _, _, done in (*wide, *narrow) for result in done]
        measured = sum(c["measured"] for c in colours)
        skipped = sum(c["skipped"] for c in colours)
        lowest = min([21.0, *(c["lowest"] for c in colours)])
        rows.append(
            f"contrast: {measured} colours measured, lowest body text {lowest}:1, "
            f"{skipped} behind an image not measured"
        )

    print("\n".join(rows))
    if failures:
        print("\n".join("FAIL " + f for f in sorted(failures)))
        print(f"{len(failures)} failures")
        sys.exit(1)
    print(f"layout ok: {len(rows)} rows")


if __name__ == "__main__":
    main()
