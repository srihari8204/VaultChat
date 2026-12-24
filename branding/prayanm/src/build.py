#!/usr/bin/env python3
"""Build every static asset: logo files, app icons and splash stills.

    python3 src/build.py            # from branding/prayanm

Vector masters are written as SVG; PNGs are rasterised from them with headless
Chromium (src/render.cjs). Run src/build_splash.py for the animation and
src/build_plate.py for the identity plate.
"""
from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

import layouts as L
from brand import (
    GRADIENT_DARK,
    GRADIENT_LIGHT,
    INDIGO,
    IVORY,
    NAME,
    SYM_HEIGHT,
    SYM_WIDTH,
    svg_doc,
    symbol_svg,
    wordmark,
    wordmark_outline_d,
)

SRC = Path(__file__).resolve().parent
ROOT = SRC.parent
jobs: list[dict] = []
opaque: list[Path] = []


def write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


def raster(svg: Path, png: Path, width: int, height: int | None = None, transparent=True, flat=False):
    """Queue an SVG for rasterising at ``width`` px (height follows the artwork)."""
    if height is None:
        import re

        vw, vh = map(float, re.search(r'viewBox="0 0 ([\d.]+) ([\d.]+)"', svg.read_text()).groups())
        height = round(width * vh / vw)
    jobs.append({"src": str(svg), "out": str(png), "width": width, "height": height, "transparent": transparent})
    if flat:
        opaque.append(png)


def main():
    tmp = Path(tempfile.mkdtemp(prefix="prayanm-"))
    logo_svg, logo_png = ROOT / "logo" / "svg", ROOT / "logo" / "png"
    icon_dir, splash_dir = ROOT / "icon", ROOT / "splash"
    H = 400.0  # working x-height; everything is vector, so this only sets coordinates

    # -- lockups -----------------------------------------------------------
    for theme, (stops, dot, ink, ground) in L.THEMES.items():
        for kind, fn, px in (("horizontal", L.lockup_horizontal, 4096), ("stacked", L.lockup_stacked, 3000)):
            defs, body, m = fn(H, theme)
            title = f"{NAME} logo, {kind}, {theme.replace('-', ' ')}"
            margin = m["wt"]                                   # hairline safety margin
            svg = write(logo_svg / f"{NAME}-logo-{kind}-{theme}.svg",
                        L.framed(defs, body, m["width"], m["height"], margin, title=title))
            raster(svg, logo_png / f"{NAME}-logo-{kind}-{theme}.png", px)
            # the same lockup on its ground, with clear space built in
            pad = m["X"] * (1.25 if kind == "horizontal" else 1.6)
            framed = write(tmp / f"{kind}-{theme}-ground.svg",
                           L.framed(defs, body, m["width"], m["height"], pad, bg=ground))
            name = "indigo" if theme == "on-dark" else "ivory"
            raster(framed, logo_png / f"{NAME}-logo-{kind}-{name}-ground.png", px, transparent=False, flat=True)

    # -- symbol ------------------------------------------------------------
    w = 256.0
    margin = w * 0.25
    box = (SYM_WIDTH * w + 2 * margin, SYM_HEIGHT * w + 2 * margin)
    for tag, kw in (
        ("gradient-on-dark", dict(stops=GRADIENT_DARK, dot=IVORY)),
        ("gradient-on-light", dict(stops=GRADIENT_LIGHT, dot=IVORY)),
        ("mono-ivory", dict(flat=IVORY)),
        ("mono-indigo", dict(flat=INDIGO)),
    ):
        defs, body = symbol_svg(w, margin, margin, **kw)
        svg = write(logo_svg / f"{NAME}-symbol-{tag}.svg", svg_doc(*box, body, defs, title=f"{NAME} symbol"))
        raster(svg, logo_png / f"{NAME}-symbol-{tag}.png", round(2048 * box[0] / box[1]), 2048)

    # -- wordmark ----------------------------------------------------------
    for tag, ink in (("ivory", IVORY), ("indigo", INDIGO)):
        wt = wordmark(H, 0, 0)["w"]
        wm = wordmark(H, wt * 1.5, wt * 1.0 - wordmark(H, 0, 0)["ink"]["top"])
        width = wm["width"] + 2 * wt
        height = wm["ink"]["bottom"] - wm["ink"]["top"] + 2 * wt
        body = f'<path d="{wordmark_outline_d(wm)}" fill="{ink}"/>'
        svg = write(logo_svg / f"{NAME}-wordmark-{tag}.svg", svg_doc(width, height, body, title=f"{NAME} wordmark"))
        raster(svg, logo_png / f"{NAME}-wordmark-{tag}.png", 4096)

    # -- app icon ----------------------------------------------------------
    master = write(icon_dir / "app-icon.svg", L.icon_svg(1024, title=f"{NAME} app icon"))
    for px in (2048, 1024, 512, 192, 180):
        raster(master, icon_dir / f"app-icon-{px}.png", px, px, transparent=False, flat=True)
    fg = write(icon_dir / "android-adaptive-foreground.svg", L.icon_foreground_svg(1024))
    raster(fg, icon_dir / "android-adaptive-foreground.png", 1024, 1024)
    bg = write(tmp / "adaptive-bg.svg", svg_doc(1024, 1024, "", bg=INDIGO))
    raster(bg, icon_dir / "android-adaptive-background.png", 1024, 1024, transparent=False, flat=True)
    mono = write(icon_dir / "android-adaptive-monochrome.svg", L.icon_monochrome_svg(1024))
    raster(mono, icon_dir / "android-adaptive-monochrome.png", 1024, 1024)
    preview = write(tmp / "icon-preview.svg", L.icon_preview_svg(1024))
    raster(preview, icon_dir / "app-icon-rounded-preview.png", 1024, 1024)
    raster(preview, icon_dir / "favicon-196.png", 196, 196)
    raster(preview, icon_dir / "favicon-48.png", 48, 48)

    # -- splash stills -----------------------------------------------------
    for theme in L.THEMES:
        tone = "dark" if theme == "on-dark" else "light"
        for wpx, hpx in ((1290, 2796), (2160, 3840)):
            svg = write(tmp / f"splash-{tone}-{wpx}.svg", L.splash_svg(wpx, hpx, theme))
            raster(svg, splash_dir / f"splash-{tone}-{wpx}x{hpx}.png", wpx, hpx, transparent=False, flat=True)
        # centred lockup on transparency, for expo-splash-screen's `image`
        defs, body, m = L.lockup_stacked(H, theme)
        side = m["width"] / L.SPLASH_WORD * 0.72
        ox, oy = (side - m["width"]) / 2, (side - m["height"]) / 2
        svg = write(tmp / f"splash-lockup-{tone}.svg",
                    svg_doc(side, side, f'<g transform="translate({ox:.3f} {oy:.3f})">{body}</g>', defs))
        raster(svg, splash_dir / f"splash-lockup-{tone}-1440.png", 1440, 1440)

    manifest = tmp / "jobs.json"
    manifest.write_text(json.dumps(jobs))
    subprocess.run(["node", str(SRC / "render.cjs"), str(manifest)], check=True, cwd=ROOT)

    # App stores reject icons with an alpha channel; flatten everything opaque.
    for png in opaque:
        Image.open(png).convert("RGB").save(png, optimize=True)
    for job in jobs:
        p = Path(job["out"])
        if p not in opaque:
            Image.open(p).save(p, optimize=True)
    print(f"built {len(jobs)} rasters")


if __name__ == "__main__":
    main()
