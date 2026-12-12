"""Build the bot's icon set and upload it as application emojis.

    python tools/build_icons.py            render PNGs to assets/icons + a preview sheet
    python tools/build_icons.py --upload   also upload any missing icons to the Discord application
    python tools/build_icons.py --upload --force   replace icons that already exist

Needs `pip install resvg-py` (build time only; the bot itself doesn't use it).
Icons are simple 24px line drawings in one consistent style. Application emojis work in every server.
"""
import argparse
import asyncio
import base64
import io
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

OUT = ROOT / "assets" / "icons"
SIZE = 128
PREFIX = "i_"

GREY = "#949BA4"      # readable on Discord's dark and light themes
WHITE = "#FFFFFF"     # for icons on coloured buttons
GREEN, RED, AMBER, BLURPLE, ORANGE = "#23A55A", "#F23F43", "#F0B232", "#5865F2", "#E67E22"

# name -> (svg body, colour, filled)
SHAPES = {
    "check":    ('<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>', GREEN, False),
    "cross":    ('<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/>', RED, False),
    "alert":    ('<path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>'
                 '<path d="M12 9v4M12 17h.01"/>', AMBER, False),
    "info":     ('<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>', BLURPLE, False),
    "shield":   ('<path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6z"/><path d="m9 12 2 2 4-4"/>', GREY, False),
    "ticket":   ('<path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4'
                 'a2 2 0 0 0-2 2z"/><path d="M13 5v2M13 11v2M13 17v2"/>', GREY, False),
    "lock":     ('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>', GREY, False),
    "unlock":   ('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.6-1.8"/>', GREY, False),
    "claim":    ('<circle cx="9" cy="8" r="4"/><path d="M2 21v-1a6 6 0 0 1 10.5-4"/><path d="m15 18 2 2 4-4"/>',
                 GREY, False),
    "user":     ('<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a7 7 0 0 1 16 0v1"/>', GREY, False),
    "link":     ('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/>'
                 '<path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>', GREY, False),
    "settings": ('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/>'
                 '<circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>', GREY, False),
    "plus":     ('<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>', GREY, False),
    "minus":    ('<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>', GREY, False),
    "ban":      ('<path d="m14.5 12.5-8 8a2.1 2.1 0 1 1-3-3l8-8"/><path d="m16 16 6-6M8 8l6-6M9 7l8 8M21 11l-8-8"/>',
                 RED, False),
    "kick":     ('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/>', GREY, False),
    "mute":     ('<path d="M11 5 6 9H3v6h3l5 4z"/><path d="m22 9-6 6M16 9l6 6"/>', GREY, False),
    "unmute":   ('<path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>', GREY, False),
    "note":     ('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/>'
                 '<path d="M14 3v6h6M8 13h8M8 17h5"/>', GREY, False),
    "trash":    ('<path d="M3 6h18M8 6V4h8v2M6 6l1 14a2 2 0 0 0 2 1h6a2 2 0 0 0 2-1l1-14"/>', GREY, False),
    "clock":    ('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', GREY, False),
    "keyboard": ('<rect x="2" y="6" width="20" height="12" rx="2"/>'
                 '<path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>', GREY, False),
    "eye":      ('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
                 GREY, False),
    "globe":    ('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
                 GREY, False),
    "chart":    ('<path d="M3 3v18h18"/><path d="M8 16v-4M13 16V8M18 16v-6"/>', GREY, False),
    "star":     ('<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9z"/>', AMBER, True),
    "dot_low":     ('<circle cx="12" cy="12" r="6"/>', GREEN, True),
    "dot_normal":  ('<circle cx="12" cy="12" r="6"/>', BLURPLE, True),
    "dot_high":    ('<circle cx="12" cy="12" r="6"/>', ORANGE, True),
    "dot_urgent":  ('<circle cx="12" cy="12" r="6"/>', RED, True),
}
# White versions for buttons with a coloured background (success / primary / danger)
ON_COLOUR = ["check", "claim", "lock", "ban", "keyboard", "ticket", "shield"]


def icon_set() -> dict[str, tuple[str, str, bool]]:
    icons = dict(SHAPES)
    for name in ON_COLOUR:
        body, _, filled = SHAPES[name]
        icons[f"{name}_w"] = (body, WHITE, filled)
    return icons


def svg(body: str, colour: str, filled: bool) -> str:
    paint = f'fill="{colour}" stroke="none"' if filled else \
        f'fill="none" stroke="{colour}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="{SIZE}" height="{SIZE}" viewBox="0 0 24 24" {paint}>{body}</svg>'


def render() -> dict[str, bytes]:
    import resvg_py
    OUT.mkdir(parents=True, exist_ok=True)
    pngs = {}
    for name, spec in icon_set().items():
        data = bytes(resvg_py.svg_to_bytes(svg_string=svg(*spec)))
        (OUT / f"{name}.png").write_bytes(data)
        pngs[name] = data
    return pngs


def preview(pngs: dict[str, bytes]):
    """Contact sheet on Discord's dark and light backgrounds, to eyeball the set."""
    from PIL import Image
    names = list(pngs)
    cell, cols = 72, 10
    rows = -(-len(names) // cols)
    sheet = Image.new("RGB", (cols * cell, rows * cell * 2), "#313338")
    sheet.paste("#FFFFFF", (0, rows * cell, cols * cell, rows * cell * 2))
    for half in (0, 1):
        for i, n in enumerate(names):
            im = Image.open(io.BytesIO(pngs[n])).convert("RGBA").resize((40, 40), Image.LANCZOS)
            x, y = (i % cols) * cell + 16, (i // cols) * cell + 16 + half * rows * cell
            sheet.paste(im, (x, y), im)
    sheet.save(OUT / "_preview.png")


async def upload(pngs: dict[str, bytes], force: bool):
    import aiohttp
    import config
    api = f"https://discord.com/api/v10/applications/{config.CLIENT_ID}/emojis"
    headers = {"Authorization": f"Bot {config.DISCORD_TOKEN}"}
    async with aiohttp.ClientSession(headers=headers) as http:
        async with http.get(api) as r:
            r.raise_for_status()
            existing = {e["name"]: e["id"] for e in (await r.json())["items"]}
        for name, data in pngs.items():
            emoji_name = PREFIX + name
            if emoji_name in existing:
                if not force:
                    continue
                async with http.delete(f"{api}/{existing[emoji_name]}") as r:
                    r.raise_for_status()
            image = "data:image/png;base64," + base64.b64encode(data).decode()
            async with http.post(api, json={"name": emoji_name, "image": image}) as r:
                if r.status >= 400:
                    print("failed", emoji_name, r.status, await r.text())
                    continue
                print("uploaded", emoji_name)
            await asyncio.sleep(0.5)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--upload", action="store_true")
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args()
    pngs = render()
    preview(pngs)
    print(f"rendered {len(pngs)} icons to {OUT}")
    if a.upload:
        asyncio.run(upload(pngs, a.force))
