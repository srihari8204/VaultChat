"""Prayanm identity: geometry, palette and SVG builders.

Everything is derived from one unit:
  * the symbol is a single line of weight ``w`` that runs origin -> arrival;
  * the wordmark is drawn (not typeset) from the same kind of line.

Coordinates are screen coordinates (y grows downwards). Angles are in degrees,
measured so that increasing angle is clockwise on screen.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

# --------------------------------------------------------------------------
# Name. Change this one line and rebuild to re-letter every asset.
# The wordmark alphabet currently covers: a m n p r y
# --------------------------------------------------------------------------
NAME = "prayanm"

# --------------------------------------------------------------------------
# Palette
# --------------------------------------------------------------------------
INDIGO = "#12143A"        # the field: the hour before sunrise
INDIGO_DEEP = "#0B0C26"
INDIGO_SOFT = "#1E2155"
IVORY = "#FBF4E6"         # paper in morning light
EMBER = "#F0452B"         # origin
SAFFRON = "#FF8A1F"       # in transit
MARIGOLD = "#FFB627"      # arrival
MIST = "#8A8FB8"          # engraved labels on indigo
SLATE = "#5B5F85"         # engraved labels on ivory

# Line gradient on the dark field, and a deeper cut for pale grounds so the
# arrival end keeps its contrast against ivory.
GRADIENT_DARK = [(0.0, EMBER), (0.5, SAFFRON), (1.0, MARIGOLD)]
GRADIENT_LIGHT = [(0.0, "#E5361D"), (0.55, "#F87214"), (1.0, "#FF9A0A")]

# --------------------------------------------------------------------------
# Symbol proportions, in units of the line weight w
# --------------------------------------------------------------------------
SYM_HEIGHT = 6.0          # overall height, cap to cap
SYM_TOP = 1.50            # straight run along the top, from the stem axis
SYM_BOWL = 1.50           # bowl radius, on the centreline
SYM_DOT = 0.25            # station dot radius: the dot is half the line
SYM_STEM = SYM_HEIGHT - 1.0                 # stem length on the centreline
SYM_WIDTH = SYM_TOP + SYM_BOWL + 1.0        # overall width
SYM_GAP = SYM_TOP - 1.0                     # clear gap between arrival and stem

# --------------------------------------------------------------------------
# Wordmark proportions, in units of the x-height h (centreline to centreline)
# --------------------------------------------------------------------------
WM_WEIGHT = 1 / 6.2       # line weight
WM_DESC = 0.66            # descender depth below the baseline
WM_GAP = 0.215            # clear space between two straight stems
WM_OVERSHOOT = 0.012      # round-capped stems rise this far past the rounds


# --------------------------------------------------------------------------
# Stroke: a centreline made of straight runs and circular arcs
# --------------------------------------------------------------------------
@dataclass
class Stroke:
    segs: list = field(default_factory=list)
    start: tuple | None = None
    cur: tuple | None = None

    def move(self, x, y):
        self.start = self.cur = (x, y)
        return self

    def line(self, x, y):
        self.segs.append(("L", self.cur, (x, y)))
        self.cur = (x, y)
        return self

    def arc(self, cx, cy, r, a0, a1):
        """Arc about (cx, cy) from angle a0 to a1 (degrees, clockwise if a1 > a0)."""
        p0 = (cx + r * math.cos(math.radians(a0)), cy + r * math.sin(math.radians(a0)))
        if self.cur is None:
            self.move(*p0)
        self.segs.append(("A", (cx, cy), r, a0, a1))
        self.cur = (cx + r * math.cos(math.radians(a1)), cy + r * math.sin(math.radians(a1)))
        return self

    # -- measurement -------------------------------------------------------
    def length(self):
        total = 0.0
        for s in self.segs:
            if s[0] == "L":
                total += math.dist(s[1], s[2])
            else:
                total += abs(math.radians(s[4] - s[3])) * s[2]
        return total

    def end(self):
        return self.cur

    # -- transforms --------------------------------------------------------
    def placed(self, scale=1.0, dx=0.0, dy=0.0):
        out = Stroke()
        t = lambda p: (p[0] * scale + dx, p[1] * scale + dy)
        out.start = t(self.start)
        out.cur = t(self.cur)
        for s in self.segs:
            if s[0] == "L":
                out.segs.append(("L", t(s[1]), t(s[2])))
            else:
                out.segs.append(("A", t(s[1]), s[2] * scale, s[3], s[4]))
        return out

    # -- output ------------------------------------------------------------
    def svg_d(self, nd=3):
        f = lambda v: f"{v:.{nd}f}".rstrip("0").rstrip(".")
        d = [f"M{f(self.start[0])} {f(self.start[1])}"]
        for s in self.segs:
            if s[0] == "L":
                d.append(f"L{f(s[2][0])} {f(s[2][1])}")
            else:
                (cx, cy), r, a0, a1 = s[1], s[2], s[3], s[4]
                sweep = 1 if a1 > a0 else 0
                # split so no single arc command exceeds 180 degrees
                n = max(1, math.ceil(abs(a1 - a0) / 180 - 1e-9))
                for i in range(1, n + 1):
                    a = a0 + (a1 - a0) * i / n
                    x = cx + r * math.cos(math.radians(a))
                    y = cy + r * math.sin(math.radians(a))
                    d.append(f"A{f(r)} {f(r)} 0 0 {sweep} {f(x)} {f(y)}")
        return " ".join(d)

    def cubics(self):
        """Centreline as cubic Beziers [(p0, c1, c2, p3), ...]; arcs split to <= 90 deg."""
        out = []
        for s in self.segs:
            if s[0] == "L":
                p0, p1 = s[1], s[2]
                out.append((p0, p0, p1, p1))
            else:
                (cx, cy), r, a0, a1 = s[1], s[2], s[3], s[4]
                n = max(1, math.ceil(abs(a1 - a0) / 90 - 1e-9))
                step = math.radians((a1 - a0) / n)
                k = 4 / 3 * math.tan(step / 4)
                for i in range(n):
                    t0 = math.radians(a0) + step * i
                    t1 = t0 + step
                    p0 = (cx + r * math.cos(t0), cy + r * math.sin(t0))
                    p3 = (cx + r * math.cos(t1), cy + r * math.sin(t1))
                    c1 = (p0[0] - k * r * math.sin(t0), p0[1] + k * r * math.cos(t0))
                    c2 = (p3[0] + k * r * math.sin(t1), p3[1] - k * r * math.cos(t1))
                    out.append((p0, c1, c2, p3))
        return out


# --------------------------------------------------------------------------
# Symbol
# --------------------------------------------------------------------------
def symbol_stroke(w=1.0, x=0.0, y=0.0):
    """The wayline: origin at the foot of the stem, arrival at the end of the bowl.

    (x, y) is the top-left of the symbol's outer bounding box.
    """
    s = Stroke()
    s.move(0, SYM_STEM).line(0, 0).line(SYM_TOP, 0).arc(SYM_TOP, SYM_BOWL, SYM_BOWL, -90, 90)
    return s.placed(w, x + w / 2, y + w / 2)


def symbol_points(w=1.0, x=0.0, y=0.0):
    ox, oy = x + w / 2, y + w / 2
    return {
        "origin": (ox, oy + SYM_STEM * w),
        "arrival": (ox + SYM_TOP * w, oy + 2 * SYM_BOWL * w),
        "bowl_centre": (ox + SYM_TOP * w, oy + SYM_BOWL * w),
        "corner": (ox, oy),
        "dot_r": SYM_DOT * w,
        "size": (SYM_WIDTH * w, SYM_HEIGHT * w),
    }


def symbol_outline_d(w=1.0, x=0.0, y=0.0, hole=True, nd=3):
    """Exact filled outline of the symbol (true arcs, no stroke needed).

    With ``hole`` the station dot is punched through (use fill-rule evenodd).
    """
    f = lambda v: f"{v:.{nd}f}".rstrip("0").rstrip(".")
    ox, oy = x + w / 2, y + w / 2
    e = w / 2
    T, R, S = SYM_TOP * w, SYM_BOWL * w, SYM_STEM * w
    P = lambda px, py: f"{f(ox + px)} {f(oy + py)}"
    d = [
        f"M{P(-e, S)}",
        f"L{P(-e, 0)}",
        f"A{f(e)} {f(e)} 0 0 1 {P(0, -e)}",                    # rounded shoulder
        f"L{P(T, -e)}",
        f"A{f(R + e)} {f(R + e)} 0 0 1 {P(T, 2 * R + e)}",      # outer bowl
        f"A{f(e)} {f(e)} 0 0 1 {P(T, 2 * R - e)}",              # arrival cap
        f"A{f(R - e)} {f(R - e)} 0 0 0 {P(T, e)}",              # inner bowl
        f"L{P(e, e)}",
        f"L{P(e, S)}",
        f"A{f(e)} {f(e)} 0 0 1 {P(-e, S)}",                    # origin cap
        "Z",
    ]
    if hole:
        r = SYM_DOT * w
        cx, cy = T, 2 * R
        d += [
            f"M{P(cx + r, cy)}",
            f"A{f(r)} {f(r)} 0 1 0 {P(cx - r, cy)}",
            f"A{f(r)} {f(r)} 0 1 0 {P(cx + r, cy)}",
            "Z",
        ]
    return " ".join(d)


def symbol_centroid(w=1.0):
    """Area centroid of the symbol, relative to its bounding-box top-left.

    Used for optical centring: the bowl makes the letter top-right heavy.
    """
    s = symbol_stroke(1.0)
    acc_x = acc_y = acc = 0.0
    for p0, c1, c2, p3 in s.cubics():
        n = 64
        prev = p0
        for i in range(1, n + 1):
            t = i / n
            mt = 1 - t
            px = mt**3 * p0[0] + 3 * mt * mt * t * c1[0] + 3 * mt * t * t * c2[0] + t**3 * p3[0]
            py = mt**3 * p0[1] + 3 * mt * mt * t * c1[1] + 3 * mt * t * t * c2[1] + t**3 * p3[1]
            L = math.dist(prev, (px, py))
            acc_x += L * (prev[0] + px) / 2
            acc_y += L * (prev[1] + py) / 2
            acc += L
            prev = (px, py)
    return (acc_x / acc * w, acc_y / acc * w)


# --------------------------------------------------------------------------
# Wordmark glyphs (unit x-height; baseline at y = 0, x-height at y = -1)
# --------------------------------------------------------------------------
def _glyph(ch):
    """Return (strokes, left_kind, right_kind, advance) for one letter.

    Strokes are listed in the order, and drawn in the direction, a hand would
    write them. kinds: 's' straight stem, 'o' round, 'r' open arm.
    """
    h = 1.0
    r = h / 2
    d = WM_DESC
    top = -h - WM_OVERSHOOT
    if ch == "p":
        stem = Stroke().move(0, top).line(0, d)
        bowl = Stroke().arc(r, -r, r, 180, 540)
        return [stem, bowl], "s", "o", 2 * r
    if ch == "a":
        bowl = Stroke().arc(r, -r, r, 0, -360)
        stem = Stroke().move(2 * r, top).line(2 * r, 0)
        return [bowl, stem], "o", "s", 2 * r
    if ch == "n":
        rn = r * 0.92
        stem = Stroke().move(0, top).line(0, 0)
        arch = Stroke().arc(rn, -(h - rn), rn, 180, 360).line(2 * rn, 0)
        return [stem, arch], "s", "s", 2 * rn
    if ch == "m":
        rm = r * 0.80
        stem = Stroke().move(0, top).line(0, 0)
        a1 = Stroke().arc(rm, -(h - rm), rm, 180, 360).line(2 * rm, 0)
        a2 = Stroke().arc(3 * rm, -(h - rm), rm, 180, 360).line(4 * rm, 0)
        return [stem, a1, a2], "s", "s", 4 * rm
    if ch == "r":
        rr = r * 0.92
        phi = 42
        stem = Stroke().move(0, top).line(0, 0)
        arm = Stroke().arc(rr, -(h - rr), rr, 180, 270 + phi)
        return [stem, arm], "s", "r", rr + rr * math.sin(math.radians(phi))
    if ch == "y":
        ry = r * 0.92
        hook = ry * 0.86
        tail = hook * 0.34
        cup = Stroke().move(0, top).line(0, -ry).arc(ry, -ry, ry, 180, 0)
        stem = (
            Stroke()
            .move(2 * ry, top)
            .line(2 * ry, d - hook)
            .arc(2 * ry - hook, d - hook, hook, 0, 90)
            .line(2 * ry - hook - tail, d)
        )
        return [cup, stem], "s", "s", 2 * ry
    raise KeyError(f"the wordmark has no drawing for {ch!r}")


_PAIR = {
    ("s", "s"): 1.00,
    ("s", "o"): 0.80,
    ("o", "s"): 0.80,
    ("o", "o"): 0.64,
    ("r", "o"): 0.30,
    ("r", "s"): 0.52,
}


def wordmark(h=1.0, x=0.0, y=0.0, name=NAME):
    """Lay the word out.

    (x, y) is the left end of the baseline *on the centreline* of the first
    stem. Returns dict with strokes (grouped per letter), weight and metrics.
    """
    w = WM_WEIGHT * h
    pen = 0.0
    letters = []
    prev_right = None
    for ch in name:
        strokes, left, right, adv = _glyph(ch)
        if prev_right is not None:
            pen += (_PAIR[(prev_right, left)] * WM_GAP + WM_WEIGHT)
        letters.append({"ch": ch, "strokes": [s.placed(h, x + pen * h, y) for s in strokes]})
        pen += adv
        prev_right = right
    width_c = pen * h
    return {
        "letters": letters,
        "w": w,
        "h": h,
        # outer (ink) box, relative to (x, y)
        "ink": {
            "left": -w / 2,
            "right": width_c + w / 2,
            "top": -(1 + WM_OVERSHOOT) * h - w / 2,
            "xtop": -h - w / 2,
            "base": w / 2,
            "bottom": WM_DESC * h + w / 2,
        },
        "width": width_c + w,
    }


def wordmark_strokes(wm):
    return [s for letter in wm["letters"] for s in letter["strokes"]]


def stroke_outline_d(stroke, w, nd=3):
    """Exact filled outline of a round-capped stroke, as true arcs.

    Valid for centrelines whose segments meet tangentially (every wordmark
    stroke does). Each outline runs clockwise, so overlapping outlines drawn in
    one path with the default non-zero fill read as their union.
    """
    f = lambda v: f"{v:.{nd}f}".rstrip("0").rstrip(".")
    e = w / 2
    pt = lambda p: f"{f(p[0])} {f(p[1])}"
    segs = stroke.segs

    # A full circle is an annulus: outer ring clockwise, inner ring anticlockwise.
    if len(segs) == 1 and segs[0][0] == "A" and abs(abs(segs[0][4] - segs[0][3]) - 360) < 1e-9:
        (cx, cy), r = segs[0][1], segs[0][2]
        d = []
        for rad, sweep in ((r + e, 1), (r - e, 0)):
            d.append(
                f"M{pt((cx + rad, cy))}"
                f"A{f(rad)} {f(rad)} 0 1 {sweep} {pt((cx - rad, cy))}"
                f"A{f(rad)} {f(rad)} 0 1 {sweep} {pt((cx + rad, cy))}Z"
            )
        return "".join(d)

    def frame(seg, at_end):
        """Point, unit tangent and side normal at one end of a segment."""
        if seg[0] == "L":
            (x0, y0), (x1, y1) = seg[1], seg[2]
            L = math.hypot(x1 - x0, y1 - y0)
            t = ((x1 - x0) / L, (y1 - y0) / L)
            p = seg[2] if at_end else seg[1]
        else:
            (cx, cy), r, a0, a1 = seg[1], seg[2], seg[3], seg[4]
            a = math.radians(a1 if at_end else a0)
            sgn = 1 if a1 > a0 else -1
            t = (-math.sin(a) * sgn, math.cos(a) * sgn)
            p = (cx + r * math.cos(a), cy + r * math.sin(a))
        return p, t, (t[1], -t[0])

    def arc_cmds(cx, cy, rad, a_from, a_to):
        sweep = 1 if a_to > a_from else 0
        n = max(1, math.ceil(abs(a_to - a_from) / 120 - 1e-9))
        out = []
        for i in range(1, n + 1):
            a = math.radians(a_from + (a_to - a_from) * i / n)
            out.append(f"A{f(rad)} {f(rad)} 0 0 {sweep} {pt((cx + rad * math.cos(a), cy + rad * math.sin(a)))}")
        return "".join(out)

    p0, _, n0 = frame(segs[0], False)
    d = [f"M{pt((p0[0] + n0[0] * e, p0[1] + n0[1] * e))}"]
    for seg in segs:                                   # out along the near side
        if seg[0] == "L":
            p, _, n = frame(seg, True)
            d.append(f"L{pt((p[0] + n[0] * e, p[1] + n[1] * e))}")
        else:
            (cx, cy), r, a0, a1 = seg[1], seg[2], seg[3], seg[4]
            d.append(arc_cmds(cx, cy, r + e if a1 > a0 else r - e, a0, a1))
    p1, _, n1 = frame(segs[-1], True)
    d.append(f"A{f(e)} {f(e)} 0 0 1 {pt((p1[0] - n1[0] * e, p1[1] - n1[1] * e))}")   # arrival cap
    for seg in reversed(segs):                         # back along the far side
        if seg[0] == "L":
            p, _, n = frame(seg, False)
            d.append(f"L{pt((p[0] - n[0] * e, p[1] - n[1] * e))}")
        else:
            (cx, cy), r, a0, a1 = seg[1], seg[2], seg[3], seg[4]
            d.append(arc_cmds(cx, cy, r - e if a1 > a0 else r + e, a1, a0))
    d.append(f"A{f(e)} {f(e)} 0 0 1 {pt((p0[0] + n0[0] * e, p0[1] + n0[1] * e))}Z")  # origin cap
    return "".join(d)


def wordmark_outline_d(wm, nd=3):
    """Every stroke of the word as one filled path of exact arcs."""
    return "".join(stroke_outline_d(s, wm["w"], nd) for s in wordmark_strokes(wm))


# --------------------------------------------------------------------------
# SVG helpers
# --------------------------------------------------------------------------
def gradient_def(gid, x1, y1, x2, y2, stops):
    s = "".join(f'<stop offset="{o}" stop-color="{c}"/>' for o, c in stops)
    return (
        f'<linearGradient id="{gid}" gradientUnits="userSpaceOnUse" '
        f'x1="{x1:.3f}" y1="{y1:.3f}" x2="{x2:.3f}" y2="{y2:.3f}">{s}</linearGradient>'
    )


def symbol_gradient_axis(w=1.0, x=0.0, y=0.0):
    """Gradient runs from the origin cap up and across to the crown of the bowl."""
    return (x + w * 0.5, y + SYM_HEIGHT * w, x + (SYM_TOP + SYM_BOWL * 0.55) * w, y)


def symbol_svg(w, x, y, gid="wayline", stops=GRADIENT_DARK, dot=IVORY, flat=None):
    """Symbol as <defs>+<g>. ``flat`` paints one solid colour with a punched dot."""
    if flat:
        return "", f'<path d="{symbol_outline_d(w, x, y, hole=True)}" fill="{flat}" fill-rule="evenodd"/>'
    pts = symbol_points(w, x, y)
    defs = gradient_def(gid, *symbol_gradient_axis(w, x, y), stops)
    body = (
        f'<path d="{symbol_outline_d(w, x, y, hole=False)}" fill="url(#{gid})"/>'
        f'<circle cx="{pts["arrival"][0]:.3f}" cy="{pts["arrival"][1]:.3f}" r="{pts["dot_r"]:.3f}" fill="{dot}"/>'
    )
    return defs, body


def svg_doc(width, height, body, defs="", bg=None, title=None):
    t = f"<title>{title}</title>" if title else ""
    rect = f'<rect width="{width}" height="{height}" fill="{bg}"/>' if bg else ""
    f = lambda v: f"{v:.3f}".rstrip("0").rstrip(".")
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{f(width)}" height="{f(height)}" '
        f'viewBox="0 0 {f(width)} {f(height)}">{t}'
        f"{'<defs>' + defs + '</defs>' if defs else ''}{rect}{body}</svg>\n"
    )
