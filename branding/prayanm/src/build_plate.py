#!/usr/bin/env python3
"""Build the identity plate: one sheet that states the whole system.

    python3 src/build_plate.py      # from branding/prayanm

Writes <name>-identity-plate.png (3600 x 4800) and .pdf (18 x 24 in, vector).
"""
from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path

import layouts as L
from brand import (
    EMBER,
    GRADIENT_DARK,
    INDIGO,
    IVORY,
    MARIGOLD,
    MIST,
    NAME,
    SAFFRON,
    SYM_BOWL,
    gradient_def,
    symbol_gradient_axis,
    symbol_outline_d,
    symbol_points,
    symbol_stroke,
    symbol_svg,
    wordmark,
    wordmark_outline_d,
)

SRC = Path(__file__).resolve().parent
ROOT = SRC.parent

W, H = 3600, 4800
M = 240                                   # margin
MONO = "'DM Mono', monospace"
SERIF = "'Instrument Serif', serif"
HAIR = 2                                  # hairline weight


def n(v):
    return f"{v:.2f}".rstrip("0").rstrip(".")


def tint(colour, opacity, ground=INDIGO):
    """``colour`` at ``opacity`` over the field, as one solid colour.

    Hairlines and labels are mixed down here instead of using transparency, so
    the PDF carries no alpha on the field and renders identically everywhere.
    """
    c = [int(colour[i:i + 2], 16) for i in (1, 3, 5)]
    g = [int(ground[i:i + 2], 16) for i in (1, 3, 5)]
    return "#" + "".join(f"{round(g[k] + (c[k] - g[k]) * opacity):02X}" for k in range(3))


def text(x, y, s, size=26, fill=MIST, anchor="start", track=0.22, family=MONO, opacity=1.0, extra=""):
    ls = f' letter-spacing="{n(size * track)}"' if track else ""
    # tracking adds a trailing gap; pull right- and centre-set labels back so they sit true
    dx = {"end": size * track, "middle": size * track / 2}.get(anchor, 0) if track else 0
    return (f'<text x="{n(x + dx)}" y="{n(y)}" font-family="{family}" font-size="{n(size)}" '
            f'fill="{tint(fill, opacity)}" text-anchor="{anchor}"{ls}{extra}>{s}</text>')


def line(x1, y1, x2, y2, opacity=0.2, sw=HAIR, colour=IVORY):
    return (f'<line x1="{n(x1)}" y1="{n(y1)}" x2="{n(x2)}" y2="{n(y2)}" stroke="{tint(colour, opacity)}" '
            f'stroke-width="{sw}"/>')


def ring(cx, cy, r, opacity=0.2, sw=HAIR, colour=IVORY):
    return (f'<circle cx="{n(cx)}" cy="{n(cy)}" r="{n(r)}" fill="none" stroke="{tint(colour, opacity)}" '
            f'stroke-width="{sw}"/>')


def dim_h(x1, x2, y, label, below=True, opacity=0.42):
    """Horizontal dimension: a line with end ticks and a centred label."""
    t = 14
    ly = y + 58 if below else y - 30
    return (line(x1, y, x2, y, opacity) + line(x1, y - t, x1, y + t, opacity) + line(x2, y - t, x2, y + t, opacity)
            + text((x1 + x2) / 2, ly, label, 26, IVORY, "middle", 0.12, opacity=0.78))


def dim_v(x, y1, y2, label, right=True, opacity=0.42):
    t = 14
    lx = x + 34 if right else x - 34
    return (line(x, y1, x, y2, opacity) + line(x - t, y1, x + t, y1, opacity) + line(x - t, y2, x + t, y2, opacity)
            + text(lx, (y1 + y2) / 2 + 9, label, 26, IVORY, "start" if right else "end", 0.12, opacity=0.78))


def figure(x, y, num, title, anchor="start"):
    return (text(x, y, f"FIG. {num}", 26, IVORY, anchor, 0.26, opacity=0.9)
            + text(x, y + 44, title, 22, MIST, anchor, 0.26))


def build():
    defs, out = [], []
    add = out.append

    # ---- header ----------------------------------------------------------
    add(text(M, 300, NAME.upper(), 34, IVORY, "start", 0.42, opacity=0.94))
    add(text(W - M, 300, "IDENTITY PLATE &#160;01", 24, MIST, "end", 0.26))
    add(line(M, 356, W - M, 356, 0.16))

    # ---- columns shared by the route and the palette ---------------------
    letters = NAME.upper()
    DISC = 47.0                                  # palette disc radius
    c1, c2 = M + DISC, W - M - DISC              # first and last column centres
    step = (c2 - c1) / (len(letters) - 1)

    # ---- fig. 1: the wayline --------------------------------------------
    w = 264.0                                   # one unit
    gx0, gy0 = (W - 6 * w) / 2, 450.0           # survey grid: 6 x 8 units
    sx, sy = gx0 + w, gy0 + w                   # symbol box: 4 x 6 units
    add(figure(M, 492, 1, "THE WAYLINE"))
    for k, phrase in enumerate(("ONE LINE", "ONE WEIGHT", "ONE DIRECTION")):
        add(text(M, 620 + 38 * k, phrase, 22, MIST, track=0.26))

    for i in range(7):
        add(line(gx0 + i * w, gy0, gx0 + i * w, gy0 + 8 * w, 0.075))
    for j in range(9):
        add(line(gx0, gy0 + j * w, gx0 + 6 * w, gy0 + j * w, 0.075))
    # a cross at every node, so the survey reads as measured and not merely ruled
    for i in range(7):
        for j in range(9):
            cx, cy = gx0 + i * w, gy0 + j * w
            add(line(cx - 9, cy, cx + 9, cy, 0.34) + line(cx, cy - 9, cx, cy + 9, 0.34))

    pts = symbol_points(w, sx, sy)
    bx, by = pts["bowl_centre"]
    ox, oy = pts["origin"]
    ax, ay = pts["arrival"]
    # the two circles the bowl is cut from
    add(ring(bx, by, (SYM_BOWL + 0.5) * w, 0.20))
    add(ring(bx, by, (SYM_BOWL - 0.5) * w, 0.20))

    defs.append(gradient_def("plate-wayline", *symbol_gradient_axis(w, sx, sy), GRADIENT_DARK))
    add(f'<path d="{symbol_outline_d(w, sx, sy, hole=False)}" fill="url(#plate-wayline)"/>')
    # the centreline: the one line the letter is, laid over its own weight
    add(f'<path d="{symbol_stroke(w, sx, sy).svg_d()}" fill="none" stroke="{INDIGO}" stroke-opacity="0.62" '
        f'stroke-width="3" stroke-dasharray="1 15" stroke-linecap="round" stroke-linejoin="round"/>')
    add(f'<circle cx="{n(ox)}" cy="{n(oy)}" r="11" fill="none" stroke="{INDIGO}" stroke-opacity="0.7" stroke-width="3"/>')
    add(f'<circle cx="{n(ax)}" cy="{n(ay)}" r="{n(pts["dot_r"])}" fill="{IVORY}"/>')
    add(line(bx - 16, by, bx + 16, by, 0.6) + line(bx, by - 16, bx, by + 16, 0.6))

    # dimensions: chain on the right, overall beyond it, width and weight below
    right = gx0 + 6 * w
    add(dim_v(right + 90, sy, sy + 4 * w, "4 w"))
    add(dim_v(right + 90, sy + 4 * w, sy + 6 * w, "2 w"))
    add(dim_v(right + 270, sy, sy + 6 * w, "6 w"))
    bottom = gy0 + 8 * w
    add(dim_h(sx, sx + 4 * w, bottom + 80, "4 w"))
    add(dim_h(sx, sx + w, sy + 6 * w + 92, "w"))

    # origin and arrival, read off as levels to the left
    lx = gx0 - 110
    for (py_, label, coord) in ((ay, "ARRIVAL", "2.0 , 3.5"), (oy, "ORIGIN", "0.5 , 5.5")):
        add(line(lx, py_, sx - 26, py_, 0.42))
        add(f'<circle cx="{n(sx - 26)}" cy="{n(py_)}" r="6" fill="{tint(IVORY, 0.7)}"/>')
        add(text(lx - 30, py_ - 6, label, 26, IVORY, "end", 0.26, opacity=0.9))
        add(text(lx - 30, py_ + 34, coord, 22, MIST, "end", 0.16))

    # ---- the route: one station for every letter ------------------------
    ry0 = 2994
    defs.append(gradient_def("plate-route", c1, 0, c2, 0, GRADIENT_DARK))
    add(f'<line x1="{n(c1)}" y1="{ry0}" x2="{n(c2)}" y2="{ry0}" stroke="url(#plate-route)" stroke-width="10" stroke-linecap="round"/>')
    for i, ch in enumerate(letters):
        cx = c1 + i * step
        if i == 0:
            add(f'<circle cx="{n(cx)}" cy="{ry0}" r="19" fill="{EMBER}"/>')
        elif i == len(letters) - 1:
            add(ring(cx, ry0, 40, 0.32))
            add(f'<circle cx="{n(cx)}" cy="{ry0}" r="19" fill="{IVORY}"/>')
        else:
            add(f'<circle cx="{n(cx)}" cy="{ry0}" r="17" fill="{INDIGO}" stroke="{IVORY}" stroke-width="5"/>')
        add(text(cx, ry0 - 74, ch, 30, IVORY, "middle", 0.0, opacity=0.92))
        add(text(cx, ry0 + 92, f"{i + 1:02d}", 20, MIST, "middle", 0.14))

    # ---- fig. 2: the word -----------------------------------------------
    fy = 3296
    add(figure(M, fy, 2, "THE WORD, DRAWN WITH THE SAME LINE"))
    h = 196.0
    wt = wordmark(h, 0, 0)["w"]
    base = fy + 372
    wm = wordmark(h, M + wt / 2, base)
    gl, gr = M, M + wm["width"] + 150
    for gy_, lab in ((base + wm["ink"]["xtop"], "X"), (base + wm["ink"]["base"], "BASE"), (base + wm["ink"]["bottom"], "DESCENT")):
        add(line(gl, gy_, gr, gy_, 0.13))
        add(text(gr + 26, gy_ + 7, lab, 20, MIST, "start", 0.24))
    add(f'<path d="{wordmark_outline_d(wm)}" fill="{IVORY}"/>')

    # ---- fig. 3: the field ----------------------------------------------
    tile = 440.0
    tx, ty = W - M - tile, base + (wm["ink"]["xtop"] + wm["ink"]["bottom"]) / 2 - tile / 2
    add(figure(tx, fy, 3, "THE FIELD"))
    iw, ix, iy = L.icon_symbol_box(tile)
    d, body = symbol_svg(iw, tx + ix, ty + iy, gid="plate-icon")
    defs.append(d)
    add(f'<path transform="translate({n(tx)} {n(ty)})" d="{L.squircle_path(tile)}" fill="{INDIGO}" '
        f'stroke="{tint(IVORY, 0.26)}" stroke-width="{HAIR}"/>')
    add(body)

    # ---- fig. 4: the light ----------------------------------------------
    py = 4176
    add(figure(M, py - 170, 4, "THE LIGHT"))
    swatches = (("INDIGO", INDIGO), ("EMBER", EMBER), ("SAFFRON", SAFFRON), ("MARIGOLD", MARIGOLD), ("IVORY", IVORY))
    for i, (name, colour) in enumerate(swatches):
        cx = c1 + i * step
        if colour == INDIGO:
            add(ring(cx, py, DISC - 1, 0.4))
        else:
            add(f'<circle cx="{n(cx)}" cy="{py}" r="{n(DISC)}" fill="{colour}"/>')
        add(text(cx, py + 106, name, 22, IVORY, "middle", 0.24, opacity=0.86))
        add(text(cx, py + 144, colour.upper(), 20, MIST, "middle", 0.14))

    # ---- footer ----------------------------------------------------------
    add(line(M, 4452, W - M, 4452, 0.16))
    add(text(M, 4540, "a line that has somewhere to go", 76, IVORY, "start", 0.0, SERIF, 0.94, ' font-style="italic"'))
    add(text(W - M, 4532, "LUMINOUS WAYFINDING", 22, MIST, "end", 0.3))

    fonts = SRC / "fonts"
    style = (
        f"@font-face{{font-family:'DM Mono';src:url('file://{fonts / 'DMMono-Regular.ttf'}');}}"
        f"@font-face{{font-family:'Instrument Serif';font-style:italic;src:url('file://{fonts / 'InstrumentSerif-Italic.ttf'}');}}"
        "@page{size:18in 24in;margin:0}html,body{margin:0;padding:0;background:" + INDIGO + "}"
        "svg{display:block;width:100vw;height:100vh}text{font-kerning:normal}"
    )
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}"><defs>{"".join(defs)}</defs>'
           f'<rect width="{W}" height="{H}" fill="{INDIGO}"/>{"".join(out)}</svg>')
    return f'<!doctype html><html><head><meta charset="utf-8"><title>{NAME} identity plate</title><style>{style}</style></head><body>{svg}</body></html>'


def main(scale=2):
    tmp = Path(tempfile.mkdtemp(prefix="prayanm-plate-"))
    page = tmp / "plate.html"
    page.write_text(build())
    job = [{"src": str(page), "out": str(ROOT / f"{NAME}-identity-plate.png"), "width": W // 2, "height": H // 2,
            "scale": scale, "pdf": str(ROOT / f"{NAME}-identity-plate.pdf"), "pdfWidth": "18in", "pdfHeight": "24in"}]
    manifest = tmp / "job.json"
    manifest.write_text(json.dumps(job))
    subprocess.run(["node", str(SRC / "render.cjs"), str(manifest)], check=True, cwd=ROOT)


if __name__ == "__main__":
    main()
