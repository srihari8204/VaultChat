#!/usr/bin/env python3
"""Build the animated splash.

    python3 src/build_splash.py     # from branding/prayanm

Outputs, all from one timeline:
  splash/<name>-splash.json          Lottie, dark ground (transparent canvas)
  splash/<name>-splash-light.json    Lottie, light ground
  splash/<name>-splash.html          self-contained player (tap to replay)
  splash/<name>-splash-1080x1920-60fps.mp4, -2160x3840-60fps.mp4, -preview.gif

The line leaves the origin, travels the letter, arrives; then the same hand
writes the word. Every moving thing is a trimmed stroke, so the file is vector
and plays at any resolution.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import layouts as L
from brand import (
    INDIGO,
    NAME,
    symbol_gradient_axis,
    symbol_points,
    symbol_stroke,
    wordmark,
    wordmark_strokes,
)

SRC = Path(__file__).resolve().parent
ROOT = SRC.parent

FPS = 60
SIDE = 1200                 # square canvas; the app centres it on the ground colour
END = 210                   # 3.5 s including the hold

# Easing curves (cubic-bezier control points)
TRAVEL = (0.66, 0.0, 0.24, 1.0)      # slow away from the origin, gentle into arrival
WRITE = (0.45, 0.0, 0.15, 1.0)       # the pen commits quickly and lands softly
ARRIVE = (0.34, 1.60, 0.64, 1.0)     # a single soft overshoot
RELEASE = (0.16, 1.0, 0.30, 1.0)
SETTLE = (0.20, 0.0, 0.10, 1.0)

# Timeline, in frames
T_ORIGIN = (6, 24)
T_LINE = (18, 80)
T_STATION = (75, 98)
T_RING = (79, 134)
T_WORD = 86                 # first stroke of the word
LETTER_STAGGER = 8.5        # each letter starts this long after the one before
STROKE_STAGGER = 6          # second stroke of a letter follows the first
WORD_DRAW = (20, 32)        # frames for the shortest and the longest stroke
INK_IN = 4                  # a stroke fades up over its first frames, so no dot pops
T_SETTLE = (0, 180)


def rgb(hexcode):
    hexcode = hexcode.lstrip("#")
    return [round(int(hexcode[i:i + 2], 16) / 255, 4) for i in (0, 2, 4)]


def static(v):
    return {"a": 0, "k": v}


def keyed(keys):
    """keys: [(frame, value, ease-to-next or None), ...]"""
    out = []
    for i, (t, v, ease) in enumerate(keys):
        vv = v if isinstance(v, list) else [v]
        k = {"t": t, "s": vv}
        if i < len(keys) - 1:
            x1, y1, x2, y2 = ease or (0.0, 0.0, 1.0, 1.0)
            n = len(vv)
            k["o"] = {"x": [x1] * n, "y": [y1] * n}
            k["i"] = {"x": [x2] * n, "y": [y2] * n}
        out.append(k)
    return {"a": 1, "k": out}


def transform(p=(0, 0), a=(0, 0), s=None, o=100):
    return {
        "o": static(o) if not isinstance(o, dict) else o,
        "r": static(0),
        "p": static([p[0], p[1], 0]),
        "a": static([a[0], a[1], 0]),
        "s": s if s is not None else static([100, 100, 100]),
    }


GROUP_TR = {"ty": "tr", "p": static([0, 0]), "a": static([0, 0]), "s": static([100, 100]),
            "r": static(0), "o": static(100), "sk": static(0), "sa": static(0)}


def bezier(stroke):
    """A brand.Stroke as a Lottie open bezier."""
    cubics = stroke.cubics()
    r = lambda v: round(v, 3)
    v, i, o = [], [], []
    for n, (p0, c1, c2, p3) in enumerate(cubics):
        if n == 0:
            v.append([r(p0[0]), r(p0[1])])
            i.append([0, 0])
        o.append([r(c1[0] - p0[0]), r(c1[1] - p0[1])])
        v.append([r(p3[0]), r(p3[1])])
        i.append([r(c2[0] - p3[0]), r(c2[1] - p3[1])])
    o.append([0, 0])
    return {"i": i, "o": o, "v": v, "c": False}


def gradient(stops):
    flat = []
    for off, colour in stops:
        flat += [off] + rgb(colour)
    return {"p": len(stops), "k": static(flat)}


def layer(ind, name, shapes, ks=None, ip=0, op=END, parent=None):
    d = {"ddd": 0, "ind": ind, "ty": 4, "nm": name, "sr": 1, "ks": ks or transform(), "ao": 0,
         "shapes": shapes, "ip": ip, "op": op, "st": 0, "bm": 0}
    if parent:
        d["parent"] = parent
    return d


def build(theme="on-dark"):
    stops, dot_colour, ink, _ = L.THEMES[theme]
    h = L.splash_lockup_h(SIDE)
    m = L.stacked_metrics(h)
    x0 = (SIDE - m["width"]) / 2
    y0 = (SIDE - m["height"]) / 2
    w = m["w"]
    sx, sy = x0 + m["sym_x"], y0
    line = symbol_stroke(w, sx, sy)
    pts = symbol_points(w, sx, sy)
    gx1, gy1, gx2, gy2 = symbol_gradient_axis(w, sx, sy)
    wm = wordmark(h, x0 + m["wt"] / 2, y0 + m["base"])
    strokes = wordmark_strokes(wm)

    RIG = 99                                    # null that carries the slow settle
    layers = []
    ind = 1

    # arrival: one ring of light leaves the station
    ox, oy = pts["arrival"]
    r0, r1 = pts["dot_r"] * 2, w * 4.6
    layers.append(layer(ind, "arrival ring", [
        {"ty": "gr", "nm": "ring", "it": [
            {"ty": "el", "nm": "ellipse", "p": static([0, 0]),
             "s": keyed([(T_RING[0], [r0, r0], RELEASE), (T_RING[1], [r1, r1], None)])},
            {"ty": "st", "nm": "stroke", "c": static(rgb(dot_colour) + [1]),
             "o": keyed([(T_RING[0], 60, (0.3, 0.0, 0.7, 1.0)), (T_RING[1], 0, None)]),
             "w": keyed([(T_RING[0], w * 0.10, RELEASE), (T_RING[1], w * 0.02, None)]),
             "lc": 2, "lj": 2, "ml": 4},
            GROUP_TR]}],
        ks=transform(p=(round(ox, 3), round(oy, 3))), ip=T_RING[0], op=T_RING[1], parent=RIG))
    ind += 1

    # the station dot
    d = pts["dot_r"] * 2
    layers.append(layer(ind, "station", [
        {"ty": "gr", "nm": "dot", "it": [
            {"ty": "el", "nm": "ellipse", "p": static([0, 0]), "s": static([round(d, 3), round(d, 3)])},
            {"ty": "fl", "nm": "fill", "c": static(rgb(dot_colour) + [1]), "o": static(100), "r": 1},
            GROUP_TR]}],
        ks=transform(p=(round(ox, 3), round(oy, 3)),
                     s=keyed([(T_STATION[0], [0, 0, 100], ARRIVE), (T_STATION[1], [100, 100, 100], None)])),
        ip=T_STATION[0], parent=RIG))
    ind += 1

    # the wayline
    grad = gradient(stops)
    layers.append(layer(ind, "wayline", [
        {"ty": "gr", "nm": "line", "it": [
            {"ty": "sh", "nm": "path", "ks": static(bezier(line))},
            {"ty": "gs", "nm": "stroke", "o": static(100), "w": static(round(w, 3)), "g": grad,
             "s": static([round(gx1, 3), round(gy1, 3)]), "e": static([round(gx2, 3), round(gy2, 3)]),
             "t": 1, "lc": 2, "lj": 2, "ml": 4},
            GROUP_TR]},
        {"ty": "tm", "nm": "travel", "s": static(0),
         "e": keyed([(T_LINE[0], 0, TRAVEL), (T_LINE[1], 100, None)]), "o": static(0), "m": 1}],
        parent=RIG))
    ind += 1

    # the origin: a point of ember that the line grows out of
    gx, gy = pts["origin"]
    layers.append(layer(ind, "origin", [
        {"ty": "gr", "nm": "dot", "it": [
            {"ty": "el", "nm": "ellipse", "p": static([0, 0]), "s": static([round(w, 3), round(w, 3)])},
            {"ty": "gf", "nm": "fill", "o": static(100), "r": 1, "g": grad,
             "s": static([round(gx1 - gx, 3), round(gy1 - gy, 3)]),
             "e": static([round(gx2 - gx, 3), round(gy2 - gy, 3)]), "t": 1},
            GROUP_TR]}],
        ks=transform(p=(round(gx, 3), round(gy, 3)),
                     s=keyed([(T_ORIGIN[0], [0, 0, 100], ARRIVE), (T_ORIGIN[1], [100, 100, 100], None)])),
        ip=T_ORIGIN[0], parent=RIG))
    ind += 1

    # the word, written letter by letter, stroke by stroke
    longest = max(s.length() for s in strokes)
    shortest = min(s.length() for s in strokes)
    last = 0
    for li, letter in enumerate(wm["letters"]):
        for si, s in enumerate(letter["strokes"]):
            t0 = round(T_WORD + li * LETTER_STAGGER + si * STROKE_STAGGER)
            share = (s.length() - shortest) / (longest - shortest)
            t1 = t0 + round(WORD_DRAW[0] + (WORD_DRAW[1] - WORD_DRAW[0]) * share)
            layers.append(layer(ind, f"{letter['ch']}{li + 1} stroke {si + 1}", [
                {"ty": "gr", "nm": "stroke", "it": [
                    {"ty": "sh", "nm": "path", "ks": static(bezier(s))},
                    {"ty": "st", "nm": "stroke", "c": static(rgb(ink) + [1]),
                     "o": keyed([(t0, 0, None), (t0 + INK_IN, 100, None)]),
                     "w": static(round(wm["w"], 3)), "lc": 2, "lj": 2, "ml": 4},
                    GROUP_TR]},
                {"ty": "tm", "nm": "write", "s": static(0),
                 "e": keyed([(t0, 0, WRITE), (t1, 100, None)]), "o": static(0), "m": 1}],
                ip=t0, parent=RIG))
            ind += 1
            last = max(last, t1)

    # the rig: the whole lockup eases down from 103% to rest
    c = SIDE / 2
    layers.append({"ddd": 0, "ind": RIG, "ty": 3, "nm": "settle", "sr": 1,
                   "ks": transform(p=(c, c), a=(c, c),
                                   s=keyed([(T_SETTLE[0], [103, 103, 100], SETTLE), (T_SETTLE[1], [100, 100, 100], None)])),
                   "ao": 0, "ip": 0, "op": END, "st": 0, "bm": 0})

    return {"v": "5.9.6", "fr": FPS, "ip": 0, "op": END, "w": SIDE, "h": SIDE,
            "nm": f"{NAME} splash ({theme})", "ddd": 0, "assets": [], "layers": layers,
            "meta": {"g": "branding/prayanm/src/build_splash.py"}}, last


HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="__GROUND__">
<title>__NAME__ splash</title>
<style>
  html, body { margin: 0; height: 100%; background: __GROUND__; overflow: hidden; }
  body { cursor: pointer; -webkit-tap-highlight-color: transparent; }
  /* The animation is a square, sized to the short side and hung a little
     above centre, exactly where the still splash places the lockup. */
  #stage { position: fixed; left: 50%; top: __CENTRE__%; width: min(100vw, 100vh); height: min(100vw, 100vh);
           transform: translate(-50%, -50%); }
  #stage svg { display: block; }
</style>
</head>
<body title="Tap to replay">
<div id="stage" role="img" aria-label="__NAME__"></div>
<script>/* lottie-web __LOTTIE_VERSION__ (light, SVG renderer), MIT licence, github.com/airbnb/lottie-web */
__PLAYER__</script>
<script>
  var data = __DATA__;
  var capture = location.hash === '#capture';
  var still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var anim = lottie.loadAnimation({
    container: document.getElementById('stage'), renderer: 'svg', loop: false,
    autoplay: !capture && !still, animationData: data,
    rendererSettings: { preserveAspectRatio: 'xMidYMid meet' }
  });
  if (still) anim.goToAndStop(data.op - 1, true);
  document.body.addEventListener('click', function () { if (!capture) anim.goToAndPlay(0, true); });
  window.__anim = anim; window.__frames = data.op; window.__ready = true;
</script>
</body>
</html>
"""

CAPTURE = r"""
const { chromium } = require('playwright');
const path = require('path');
(async () => {
  const [,, html, outdir, width, height, scale] = process.argv;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: +width, height: +height }, deviceScaleFactor: +scale });
  await page.goto('file://' + path.resolve(html) + '#capture');
  await page.waitForFunction(() => window.__ready === true);
  const frames = await page.evaluate(() => window.__frames);
  for (let f = 0; f < frames; f++) {
    await page.evaluate((n) => window.__anim.goToAndStop(n, true), f);
    await page.screenshot({ path: path.join(outdir, 'f_' + String(f).padStart(4, '0') + '.png') });
  }
  await browser.close();
  console.log(frames + ' frames');
})();
"""


def find_player():
    for cand in (SRC / "vendor" / "lottie_light.min.js",):
        if cand.exists():
            return cand
    sys.exit("missing src/vendor/lottie_light.min.js (npm i lottie-web, copy build/player/lottie_light.min.js)")


def main():
    out = ROOT / "splash"
    out.mkdir(exist_ok=True)
    dark, last = build("on-dark")
    light, _ = build("on-light")
    compact = dict(separators=(",", ":"))
    (out / f"{NAME}-splash.json").write_text(json.dumps(dark, **compact))
    (out / f"{NAME}-splash-light.json").write_text(json.dumps(light, **compact))
    print(f"lottie: {len(dark['layers'])} layers, last stroke lands at frame {last} of {END}")

    html = (HTML.replace("__PLAYER__", find_player().read_text())
            .replace("__DATA__", json.dumps(dark, **compact))
            .replace("__GROUND__", INDIGO).replace("__NAME__", NAME)
            .replace("__CENTRE__", f"{L.SPLASH_CENTRE * 100:g}")
            .replace("__LOTTIE_VERSION__", "5.13.0"))
    page = out / f"{NAME}-splash.html"
    page.write_text(html)

    if "--no-video" in sys.argv:
        return
    tmp = Path(tempfile.mkdtemp(prefix="prayanm-splash-"))
    cap = tmp / "capture.cjs"
    cap.write_text(CAPTURE)
    x264 = ["-c:v", "libx264", "-preset", "slow", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            "-vf", "scale=out_color_matrix=bt709:out_range=tv",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"]
    for scale, crf in ((1, 12), (2, 14)):
        frames = tmp / f"x{scale}"
        frames.mkdir()
        subprocess.run(["node", str(cap), str(page), str(frames), "1080", "1920", str(scale)], check=True)
        mp4 = out / f"{NAME}-splash-{1080 * scale}x{1920 * scale}-{FPS}fps.mp4"
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", str(frames / "f_%04d.png"),
                        *x264, "-crf", str(crf), str(mp4)], check=True)
        print(f"  {mp4.name}  {mp4.stat().st_size / 1024:.0f} KB")
        if scale == 1:
            gif = out / f"{NAME}-splash-preview.gif"
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", str(frames / "f_%04d.png"),
                            "-filter_complex",
                            "[0:v]fps=30,scale=540:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];"
                            "[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
                            str(gif)], check=True)
            print(f"  {gif.name}  {gif.stat().st_size / 1024:.0f} KB")
            shutil.copytree(frames, Path(tempfile.gettempdir()) / "prayanm-last-frames", dirs_exist_ok=True)
    shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
