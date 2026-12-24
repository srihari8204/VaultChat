"""Lockups, app icon and splash still, composed from brand.py geometry."""
from __future__ import annotations

from brand import (
    GRADIENT_DARK,
    GRADIENT_LIGHT,
    INDIGO,
    IVORY,
    NAME,
    SYM_HEIGHT,
    SYM_WIDTH,
    WM_DESC,
    WM_WEIGHT,
    svg_doc,
    symbol_svg,
    wordmark,
    wordmark_outline_d,
)

# Optical correction: the stem carries the letter's weight on the left and the
# bowl carries it upward, so a box-centred symbol reads slightly high and left.
# These nudges (in line weights) settle it on the true centre.
OPTICAL_DX = 0.08
OPTICAL_DY = 0.16

# Stacked lockup: symbol height and the gap below it, in x-heights (centreline).
STACK_SYMBOL = 4.00
STACK_GAP = 1.50

THEMES = {
    # name: (line gradient, station dot, lettering, ground)
    "on-dark": (GRADIENT_DARK, IVORY, IVORY, INDIGO),
    "on-light": (GRADIENT_LIGHT, IVORY, INDIGO, IVORY),
}


def horizontal_metrics(h):
    wt = WM_WEIGHT * h
    X = h + wt                              # x-height, ink to ink
    Hs = X + 2 * WM_DESC * h                # symbol spans descender line to its mirror
    w = Hs / SYM_HEIGHT
    gap = h                                 # one x-height of air
    base = WM_DESC * h + h + wt / 2         # baseline (centreline), from symbol top
    wm_x = SYM_WIDTH * w + gap + wt / 2
    wm = wordmark(h, wm_x, base)
    return {"h": h, "wt": wt, "X": X, "Hs": Hs, "w": w, "gap": gap, "base": base, "wm": wm,
            "width": SYM_WIDTH * w + gap + wm["width"], "height": Hs}


def stacked_metrics(h):
    wt = WM_WEIGHT * h
    X = h + wt
    Hs = STACK_SYMBOL * h
    w = Hs / SYM_HEIGHT
    gap = STACK_GAP * h
    probe = wordmark(h, 0, 0)
    width = probe["width"]
    sym_x = (width - SYM_WIDTH * w) / 2 + OPTICAL_DX * w
    base = Hs + gap + h + wt / 2            # baseline (centreline), from symbol top
    wm = wordmark(h, wt / 2, base)
    return {"h": h, "wt": wt, "X": X, "Hs": Hs, "w": w, "gap": gap, "base": base, "wm": wm,
            "sym_x": sym_x, "width": width, "height": base + WM_DESC * h + wt / 2}


def lockup_horizontal(h, theme="on-dark", x=0.0, y=0.0, gid="wayline"):
    stops, dot, ink, _ = THEMES[theme]
    m = horizontal_metrics(h)
    defs, sym = symbol_svg(m["w"], x, y, gid=gid, stops=stops, dot=dot)
    wm = wordmark(h, x + SYM_WIDTH * m["w"] + m["gap"] + m["wt"] / 2, y + m["base"])
    body = sym + f'<path d="{wordmark_outline_d(wm)}" fill="{ink}"/>'
    return defs, body, m


def lockup_stacked(h, theme="on-dark", x=0.0, y=0.0, gid="wayline"):
    stops, dot, ink, _ = THEMES[theme]
    m = stacked_metrics(h)
    defs, sym = symbol_svg(m["w"], x + m["sym_x"], y, gid=gid, stops=stops, dot=dot)
    wm = wordmark(h, x + m["wt"] / 2, y + m["base"])
    body = sym + f'<path d="{wordmark_outline_d(wm)}" fill="{ink}"/>'
    return defs, body, m


def framed(defs, body_fn, width, height, pad, bg=None, title=None):
    """Wrap artwork drawn at the origin in a document with ``pad`` on every side."""
    body = f'<g transform="translate({pad:.3f} {pad:.3f})">{body_fn}</g>'
    return svg_doc(width + 2 * pad, height + 2 * pad, body, defs, bg=bg, title=title)


# --------------------------------------------------------------------------
# App icon
# --------------------------------------------------------------------------
ICON_SYMBOL = 0.5625        # symbol height as a share of the tile (576 / 1024)
ADAPTIVE_SYMBOL = 0.40      # inside Android's 66/108 safe zone


def icon_symbol_box(size, share=ICON_SYMBOL):
    w = size * share / SYM_HEIGHT
    x = (size - SYM_WIDTH * w) / 2 + OPTICAL_DX * w
    y = (size - SYM_HEIGHT * w) / 2 + OPTICAL_DY * w
    return w, x, y


def icon_svg(size=1024, share=ICON_SYMBOL, ground=INDIGO, title=None):
    w, x, y = icon_symbol_box(size, share)
    defs, sym = symbol_svg(w, x, y)
    return svg_doc(size, size, sym, defs, bg=ground, title=title)


def icon_foreground_svg(size=1024, share=ADAPTIVE_SYMBOL):
    w, x, y = icon_symbol_box(size, share)
    defs, sym = symbol_svg(w, x, y)
    return svg_doc(size, size, sym, defs)


def icon_monochrome_svg(size=1024, share=ADAPTIVE_SYMBOL, colour="#FFFFFF"):
    w, x, y = icon_symbol_box(size, share)
    _, sym = symbol_svg(w, x, y, flat=colour)
    return svg_doc(size, size, sym)


def squircle_path(size, n=5.0, steps=720):
    """Superellipse tile used only for presentation previews."""
    import math

    a = size / 2
    pts = []
    for i in range(steps):
        t = 2 * math.pi * i / steps
        c, s = math.cos(t), math.sin(t)
        x = a + a * (abs(c) ** (2 / n)) * (1 if c >= 0 else -1)
        y = a + a * (abs(s) ** (2 / n)) * (1 if s >= 0 else -1)
        pts.append(f"{x:.2f} {y:.2f}")
    return "M" + " L".join(pts) + "Z"


def icon_preview_svg(size=1024):
    w, x, y = icon_symbol_box(size)
    defs, sym = symbol_svg(w, x, y)
    clip = f'<clipPath id="tile"><path d="{squircle_path(size)}"/></clipPath>'
    body = f'<g clip-path="url(#tile)"><rect width="{size}" height="{size}" fill="{INDIGO}"/>{sym}</g>'
    return svg_doc(size, size, body, defs + clip)


# --------------------------------------------------------------------------
# Splash
# --------------------------------------------------------------------------
SPLASH_WORD = 0.58          # wordmark width as a share of the screen's short side
SPLASH_CENTRE = 0.470       # lockup centre, as a share of screen height


def splash_lockup_h(short_side):
    """x-height that makes the wordmark SPLASH_WORD of the short side."""
    probe = wordmark(1.0, 0, 0)
    return short_side * SPLASH_WORD / probe["width"]


def splash_svg(width, height, theme="on-dark"):
    _, _, _, ground = THEMES[theme]
    h = splash_lockup_h(min(width, height))
    m = stacked_metrics(h)
    x = (width - m["width"]) / 2
    y = height * SPLASH_CENTRE - m["height"] / 2
    defs, body, _ = lockup_stacked(h, theme, x, y)
    return svg_doc(width, height, body, defs, bg=ground, title=f"{NAME} splash")
