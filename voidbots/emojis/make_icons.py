"""Makes the bots' icon PNGs.

    python make_icons.py draw     draw the extra icons (NEW_ICONS) as base PNGs in emojis/
    python make_icons.py themes   recolour every base PNG into emojis/themes/<set>/
    python make_icons.py check    render src/key.svg and compare it with key.png

The base icons are Lucide shapes (ISC licence) drawn with rounded 2px strokes and a
white-to-navy gradient, 128x128. Each bot uploads one themed set as its own
application emojis (ui_v2.set_theme picks the set), so every server sees the
icons in its bot's colour. ok / error / warning icons get green / red / amber in
every set. Needs Pillow. Made 2026-12-10.
"""
from __future__ import annotations

import math
import os
import re
import sys
import xml.etree.ElementTree as ET

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
SIZE = 128
SS = 8                                    # supersampling for smooth edges
SCALE = 0.88                              # same inset as the original icons
STROKE = 2.273                            # in 24-unit space before the inset
BASE_LIGHT = (255, 255, 255)
BASE_DARK = (0x1C, 0x2C, 0x59)
GRAD_FROM = (4.11, 4.11)                  # gradient line, 24-unit space
GRAD_TO = (19.67, 19.67)

# name: (light, dark) for the gradient in each set
THEMES = {
    # purple made darker for the main bot 2026-12-11, twice (was (0xE8, 0xD5, 0xF5), (0x8E, 0x44, 0xAD))
    "purple": ((0xA6, 0x6F, 0xD0), (0x4E, 0x20, 0x63)),
    "pink":   ((0xFB, 0xCF, 0xE8), (0xDB, 0x27, 0x77)),
    "blue":   ((0xBF, 0xDB, 0xFE), (0x25, 0x63, 0xEB)),
    "green":  ((0xBB, 0xF7, 0xD0), (0x16, 0xA3, 0x4A)),
}
FIXED = {                                 # feedback icons: same colours in every set
    "yes":      ((0xBB, 0xF7, 0xD0), (0x16, 0xA3, 0x4A)),
    "no":       ((0xFE, 0xCA, 0xCA), (0xDC, 0x26, 0x26)),
    "triangle": ((0xFD, 0xE6, 0x8A), (0xD9, 0x77, 0x06)),
}

NEW_ICONS = {
    "hash": '<line x1="4" x2="20" y1="9" y2="9"/><line x1="4" x2="20" y1="15" y2="15"/>'
            '<line x1="10" x2="8" y1="3" y2="21"/><line x1="16" x2="14" y1="3" y2="21"/>',
    "mic": '<path d="M12 19v3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/>'
           '<rect x="9" y="2" width="6" height="13" rx="3"/>',
    "folder": '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4'
              'a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    "tag": '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704'
           'a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5"/>',
    "plus": '<path d="M5 12h14"/><path d="M12 5v14"/>',
    "image": '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/>'
             '<path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
    "send": '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5'
            'a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.112z"/><path d="m21.854 2.147-10.94 10.939"/>',
    "sparkles": '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936'
                'A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937'
                'l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135'
                'a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/>'
                '<path d="M5 18H3"/>',
    "megaphone": '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
    "star": '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756'
            'a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56'
            'l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139'
            'a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755'
            'a2.122 2.122 0 0 0 1.597-1.16z"/>',
    "palette": '<path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8'
               'l.3.4a1.75 1.75 0 0 1-1.4 2.8z"/><circle cx="13.5" cy="6.5" r=".5"/>'
               '<circle cx="17.5" cy="10.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/>'
               '<circle cx="8.5" cy="7.5" r=".5"/>',
    "users": '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>'
             '<path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    "package": '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0'
               'l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/>'
               '<path d="m3.3 7 7.703 4.734a2 2 0 0 0 1.994 0L20.7 7"/><path d="m7.5 4.27 9 5.15"/>',
    "download": '<path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>'
                '<path d="m7 10 5 5 5-5"/>',
    "mail": '<path d="m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7"/>'
            '<rect x="2" y="4" width="20" height="16" rx="2"/>',
    # added 2026-12-13: product panels (aim, vehicle, movement, visuals)
    "view": '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/>'
            '<circle cx="12" cy="12" r="3"/>',
    "crosshair": '<circle cx="12" cy="12" r="10"/><line x1="22" x2="18" y1="12" y2="12"/><line x1="6" x2="2" y1="12" y2="12"/><line x1="12" x2="12" y1="6" y2="2"/><line x1="12" x2="12" y1="22" y2="18"/>',
    "target": '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
    "car": '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/>',
    "move": '<path d="M12 2v20"/><path d="m15 19-3 3-3-3"/><path d="m19 9 3 3-3 3"/><path d="M2 12h20"/><path d="m5 9-3 3 3 3"/><path d="m9 5 3-3 3 3"/>',
}


# ─── tiny SVG stroke renderer (enough for Lucide icons) ──────────────────────

_TOKEN = re.compile(r"[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")
_ARGS = {"M": 2, "L": 2, "H": 1, "V": 1, "C": 6, "S": 4, "Q": 4, "T": 2, "A": 7, "Z": 0}


def _tokens(d: str) -> list:
    out = []
    i = 0
    cmd = None
    while i < len(d):
        c = d[i]
        if c.isspace() or c == ",":
            i += 1
            continue
        if c.isalpha():
            cmd = c
            out.append(c)
            i += 1
            continue
        # arc flags may be written without separators ("0 01.4" or "011.4")
        if cmd in ("A", "a"):
            arg_index = (len(out) - _last_cmd_index(out) - 1) % 7
            if arg_index in (3, 4) and c in "01":
                out.append(float(c))
                i += 1
                continue
        m = _TOKEN.match(d, i)
        if not m:
            raise ValueError(f"bad path data near {d[i:i + 12]!r}")
        out.append(float(m.group(0)))
        i = m.end()
    return out


def _last_cmd_index(out: list) -> int:
    for j in range(len(out) - 1, -1, -1):
        if isinstance(out[j], str):
            return j
    return -1


def _cubic(p0, p1, p2, p3, n=24):
    pts = []
    for k in range(1, n + 1):
        t = k / n
        a = (1 - t) ** 3
        b = 3 * (1 - t) ** 2 * t
        c = 3 * (1 - t) * t ** 2
        d = t ** 3
        pts.append((a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
                    a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]))
    return pts


def _quad(p0, p1, p2, n=20):
    pts = []
    for k in range(1, n + 1):
        t = k / n
        pts.append(((1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * p1[0] + t ** 2 * p2[0],
                    (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * p1[1] + t ** 2 * p2[1]))
    return pts


def _arc(p0, rx, ry, phi_deg, large, sweep, p1):
    """SVG arc (endpoint form) as points after p0 (spec section F.6)."""
    if p0 == p1:
        return []
    rx, ry = abs(rx), abs(ry)
    if rx == 0 or ry == 0:
        return [p1]
    phi = math.radians(phi_deg % 360)
    cos_p, sin_p = math.cos(phi), math.sin(phi)
    dx, dy = (p0[0] - p1[0]) / 2, (p0[1] - p1[1]) / 2
    x1p = cos_p * dx + sin_p * dy
    y1p = -sin_p * dx + cos_p * dy
    lam = (x1p ** 2) / (rx ** 2) + (y1p ** 2) / (ry ** 2)
    if lam > 1:
        s = math.sqrt(lam)
        rx, ry = rx * s, ry * s
    num = rx ** 2 * ry ** 2 - rx ** 2 * y1p ** 2 - ry ** 2 * x1p ** 2
    den = rx ** 2 * y1p ** 2 + ry ** 2 * x1p ** 2
    coef = math.sqrt(max(0.0, num / den)) if den else 0.0
    if bool(large) == bool(sweep):
        coef = -coef
    cxp = coef * rx * y1p / ry
    cyp = -coef * ry * x1p / rx
    cx = cos_p * cxp - sin_p * cyp + (p0[0] + p1[0]) / 2
    cy = sin_p * cxp + cos_p * cyp + (p0[1] + p1[1]) / 2

    def ang(ux, uy, vx, vy):
        a = math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)
        return a

    th1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry)
    dth = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry)
    if not sweep and dth > 0:
        dth -= 2 * math.pi
    elif sweep and dth < 0:
        dth += 2 * math.pi
    n = max(6, int(abs(dth) / (math.pi / 32)) + 1)
    pts = []
    for k in range(1, n + 1):
        t = th1 + dth * k / n
        x = cx + rx * math.cos(t) * cos_p - ry * math.sin(t) * sin_p
        y = cy + rx * math.cos(t) * sin_p + ry * math.sin(t) * cos_p
        pts.append((x, y))
    pts[-1] = p1
    return pts


def path_polylines(d: str) -> list:
    """Path data -> list of polylines (lists of points), 24-unit space."""
    toks = _tokens(d)
    lines = []
    cur = None
    start = (0.0, 0.0)
    pos = (0.0, 0.0)
    last_ctrl = None
    last_cmd = None
    i = 0
    cmd = None
    while i < len(toks):
        if isinstance(toks[i], str):
            cmd = toks[i]
            i += 1
            if cmd in "Zz":
                if cur is not None:
                    cur.append(start)
                pos = start
                last_ctrl = None
                last_cmd = "Z"
                continue
        if cmd is None:
            raise ValueError("path data must start with a command")
        n = _ARGS[cmd.upper()]
        args = toks[i:i + n]
        if len(args) < n or any(isinstance(a, str) for a in args):
            raise ValueError(f"not enough numbers for {cmd}")
        i += n
        rel = cmd.islower()
        up = cmd.upper()
        ox, oy = pos if rel else (0.0, 0.0)
        if up == "M":
            pos = (ox + args[0], oy + args[1])
            start = pos
            cur = [pos]
            lines.append(cur)
            cmd = "l" if rel else "L"       # extra pairs after M are line-tos
            last_ctrl = None
        elif up == "L":
            pos = (ox + args[0], oy + args[1])
            cur.append(pos)
            last_ctrl = None
        elif up == "H":
            pos = ((pos[0] if rel else 0.0) + args[0], pos[1])
            cur.append(pos)
            last_ctrl = None
        elif up == "V":
            pos = (pos[0], (pos[1] if rel else 0.0) + args[0])
            cur.append(pos)
            last_ctrl = None
        elif up == "C":
            c1 = (ox + args[0], oy + args[1])
            c2 = (ox + args[2], oy + args[3])
            end = (ox + args[4], oy + args[5])
            cur.extend(_cubic(pos, c1, c2, end))
            last_ctrl, pos = c2, end
        elif up == "S":
            c1 = (2 * pos[0] - last_ctrl[0], 2 * pos[1] - last_ctrl[1]) if (last_ctrl and last_cmd in "CcSs") else pos
            c2 = (ox + args[0], oy + args[1])
            end = (ox + args[2], oy + args[3])
            cur.extend(_cubic(pos, c1, c2, end))
            last_ctrl, pos = c2, end
        elif up == "Q":
            c1 = (ox + args[0], oy + args[1])
            end = (ox + args[2], oy + args[3])
            cur.extend(_quad(pos, c1, end))
            last_ctrl, pos = c1, end
        elif up == "T":
            c1 = (2 * pos[0] - last_ctrl[0], 2 * pos[1] - last_ctrl[1]) if (last_ctrl and last_cmd in "QqTt") else pos
            end = (ox + args[0], oy + args[1])
            cur.extend(_quad(pos, c1, end))
            last_ctrl, pos = c1, end
        elif up == "A":
            end = (ox + args[5], oy + args[6])
            cur.extend(_arc(pos, args[0], args[1], args[2], args[3], args[4], end))
            pos = end
            last_ctrl = None
        last_cmd = cmd
    return lines


def _circle(cx, cy, r, n=96):
    return [[(cx + r * math.cos(2 * math.pi * k / n), cy + r * math.sin(2 * math.pi * k / n)) for k in range(n + 1)]]


def _rect_path(x, y, w, h, rx, ry):
    if not rx and not ry:
        return f"M{x} {y}h{w}v{h}h{-w}z"
    rx = rx or ry
    ry = ry or rx
    rx, ry = min(rx, w / 2), min(ry, h / 2)
    return (f"M{x + rx} {y}H{x + w - rx}A{rx} {ry} 0 0 1 {x + w} {y + ry}V{y + h - ry}"
            f"A{rx} {ry} 0 0 1 {x + w - rx} {y + h}H{x + rx}A{rx} {ry} 0 0 1 {x} {y + h - ry}"
            f"V{y + ry}A{rx} {ry} 0 0 1 {x + rx} {y}z")


def svg_polylines(inner: str) -> list:
    """Lucide-style SVG elements -> polylines."""
    root = ET.fromstring(f'<g xmlns="http://www.w3.org/2000/svg">{inner}</g>')
    out = []
    for el in root.iter():
        tag = el.tag.split("}")[-1]
        a = el.attrib
        f = lambda k, dflt=0.0: float(a.get(k, dflt))
        if tag == "path":
            out.extend(path_polylines(a["d"]))
        elif tag == "line":
            out.append([(f("x1"), f("y1")), (f("x2"), f("y2"))])
        elif tag == "circle":
            out.extend(_circle(f("cx"), f("cy"), f("r")))
        elif tag == "ellipse":
            rx, ry = f("rx"), f("ry")
            out.append([(f("cx") + rx * math.cos(2 * math.pi * k / 96), f("cy") + ry * math.sin(2 * math.pi * k / 96))
                        for k in range(97)])
        elif tag == "rect":
            rx = a.get("rx")
            ry = a.get("ry")
            out.extend(path_polylines(_rect_path(f("x"), f("y"), f("width"), f("height"),
                                                 float(rx) if rx else 0.0, float(ry) if ry else 0.0)))
        elif tag in ("polyline", "polygon"):
            nums = [float(v) for v in re.findall(r"[-+]?(?:\d+\.?\d*|\.\d+)", a.get("points", ""))]
            pts = list(zip(nums[0::2], nums[1::2]))
            if tag == "polygon" and pts:
                pts.append(pts[0])
            out.append(pts)
    return out


def _to_px(p):
    k = SIZE * SS / 24.0
    x = 12 + SCALE * (p[0] - 12)
    y = 12 + SCALE * (p[1] - 12)
    return (x * k, y * k)


def render(inner: str, light=BASE_LIGHT, dark=BASE_DARK) -> Image.Image:
    big = SIZE * SS
    mask = Image.new("L", (big, big), 0)
    dr = ImageDraw.Draw(mask)
    w = STROKE * SCALE * big / 24.0
    r = w / 2
    for line in svg_polylines(inner):
        pts = [_to_px(p) for p in line]
        for p in pts:
            dr.ellipse((p[0] - r, p[1] - r, p[0] + r, p[1] + r), fill=255)
        for p0, p1 in zip(pts, pts[1:]):
            dx, dy = p1[0] - p0[0], p1[1] - p0[1]
            ln = math.hypot(dx, dy)
            if ln == 0:
                continue
            nx, ny = -dy / ln * r, dx / ln * r
            dr.polygon([(p0[0] + nx, p0[1] + ny), (p1[0] + nx, p1[1] + ny),
                        (p1[0] - nx, p1[1] - ny), (p0[0] - nx, p0[1] - ny)], fill=255)
    mask = mask.resize((SIZE, SIZE), Image.Resampling.BOX)
    return _gradient(mask, light, dark)


def _gradient(mask: Image.Image, light, dark) -> Image.Image:
    g0 = _to_px(GRAD_FROM)
    g1 = _to_px(GRAD_TO)
    g0 = (g0[0] / SS, g0[1] / SS)
    g1 = (g1[0] / SS, g1[1] / SS)
    vx, vy = g1[0] - g0[0], g1[1] - g0[1]
    vv = vx * vx + vy * vy
    img = Image.new("RGBA", (SIZE, SIZE))
    px = img.load()
    mk = mask.load()
    for y in range(SIZE):
        for x in range(SIZE):
            a = mk[x, y]
            if not a:
                px[x, y] = (0, 0, 0, 0)
                continue
            t = ((x + 0.5 - g0[0]) * vx + (y + 0.5 - g0[1]) * vy) / vv
            t = min(1.0, max(0.0, t))
            px[x, y] = tuple(round(light[i] + (dark[i] - light[i]) * t) for i in range(3)) + (a,)
    return img


# ─── recolouring the base PNGs ────────────────────────────────────────────────

def recolour(img: Image.Image, light, dark) -> Image.Image:
    """Move each pixel from the base white->navy gradient onto light->dark."""
    img = img.convert("RGBA")
    out = Image.new("RGBA", img.size)
    src = img.load()
    dst = out.load()
    c0, c1 = BASE_LIGHT, BASE_DARK
    d = [c1[i] - c0[i] for i in range(3)]
    dd = sum(v * v for v in d)
    for y in range(img.size[1]):
        for x in range(img.size[0]):
            r, g, b, a = src[x, y]
            if not a:
                dst[x, y] = (0, 0, 0, 0)
                continue
            t = ((r - c0[0]) * d[0] + (g - c0[1]) * d[1] + (b - c0[2]) * d[2]) / dd
            t = min(1.0, max(0.0, t))
            dst[x, y] = tuple(round(light[i] + (dark[i] - light[i]) * t) for i in range(3)) + (a,)
    return out


def _base_stems() -> list:
    sys.path.insert(0, os.path.dirname(HERE))
    try:
        import ui_v2  # noqa: E402  (only for the list of icon files)
        return sorted(set(ui_v2.ICON_FILES.values()))
    finally:
        sys.path.pop(0)


def cmd_draw() -> None:
    os.makedirs(os.path.join(HERE, "src"), exist_ok=True)
    for name, inner in NEW_ICONS.items():
        render(inner).save(os.path.join(HERE, f"{name}.png"), optimize=True)
        svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 24 24"><defs>'
               '<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="4.11" y1="4.11" x2="19.67" y2="19.67">'
               '<stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#1C2C59"/></linearGradient></defs>'
               '<g transform="translate(12 12) scale(0.88) translate(-12 -12)" fill="none" stroke="url(#g)" '
               f'stroke-width="2.273" stroke-linecap="round" stroke-linejoin="round">{inner}</g></svg>')
        with open(os.path.join(HERE, "src", f"{name}.svg"), "w", encoding="utf-8") as fh:
            fh.write(svg)
        print("drew", name)


def cmd_themes() -> None:
    stems = _base_stems()
    for theme, (light, dark) in THEMES.items():
        folder = os.path.join(HERE, "themes", theme)
        os.makedirs(folder, exist_ok=True)
        made = 0
        for stem in stems:
            path = os.path.join(HERE, f"{stem}.png")
            if not os.path.isfile(path):
                print("  missing", path)
                continue
            lo, hi = FIXED.get(stem, (light, dark))
            recolour(Image.open(path), lo, hi).save(os.path.join(folder, f"{stem}.png"), optimize=True)
            made += 1
        print(f"{theme}: {made} icons")


def cmd_check() -> None:
    with open(os.path.join(HERE, "src", "key.svg"), encoding="utf-8") as fh:
        svg = fh.read()
    inner = re.search(r'stroke-linejoin="round">(.*)</g></svg>', svg, re.S).group(1)
    mine = render(inner)
    ref = Image.open(os.path.join(HERE, "key.png")).convert("RGBA")
    ma, ra = mine.getchannel("A").tobytes(), ref.getchannel("A").tobytes()
    diff = sum(abs(a - b) for a, b in zip(ma, ra)) / (SIZE * SIZE)
    print(f"key.svg vs key.png: mean alpha difference {diff:.2f} / 255")
    if len(sys.argv) > 2:  # optional: save my render to compare by eye
        mine.save(sys.argv[2])


if __name__ == "__main__":
    {"draw": cmd_draw, "themes": cmd_themes, "check": cmd_check}[sys.argv[1] if len(sys.argv) > 1 else "check"]()
