"""Header banners for bot panels (added 2026-12-12).

A panel gets a banner by having a picture named after it in the banner folder: `tickets.gif` goes on top of the
main bot's ticket panel, `customer_rules.gif` on the customer bot's rules, and so on (GIF, PNG, JPG or WEBP).
No file, no banner: the panel then looks the way it did before.

The picture is sent along with the panel message itself (an attachment the card points at), so it never
expires and needs no hosting. Both bots use this:

    panel_banners.setup(data_dir)              once, at import
    body.extend(panel_banners.gallery("tickets"))      in a panel's payload
    files = panel_banners.files_in(payload)            before sending: what has to go up with it
    await panel_banners.send("POST", url, token, payload, files)

Folder: BANNER_DIR from the bot's settings if set, else `banners` next to the bot's database.
"""
from __future__ import annotations

import json
import logging
import os
from typing import Optional

import aiohttp

log = logging.getLogger("PanelBanners")

EXTS = (".gif", ".png", ".jpg", ".jpeg", ".webp")
PREFIX = "attachment://"
_state = {"dir": ""}


def setup(data_dir: str) -> str:
    _state["dir"] = os.environ.get("BANNER_DIR", "").strip() or os.path.join(data_dir, "banners")
    return _state["dir"]


def folder() -> str:
    return _state["dir"]


def file_for(name: str) -> Optional[str]:
    """The banner picture saved for this panel, or None."""
    if not name or not _state["dir"]:
        return None
    for ext in EXTS:
        path = os.path.join(_state["dir"], name + ext)
        if os.path.isfile(path):
            return path
    return None


def has(name: str) -> bool:
    return file_for(name) is not None


def gallery(name: str) -> list:
    """The banner as the first block of a panel ([] when there is no picture for it)."""
    path = file_for(name)
    if not path:
        return []
    return [{"type": 12, "items": [{"media": {"url": PREFIX + os.path.basename(path)}}]}]


def files_in(payload: dict) -> list:
    """[(upload name, path)] for every banner the payload points at."""
    found: list = []

    def walk(node) -> None:
        if isinstance(node, dict):
            url = (node.get("media") or {}).get("url") if isinstance(node.get("media"), dict) else None
            if isinstance(url, str) and url.startswith(PREFIX):
                name = url[len(PREFIX):]
                path = os.path.join(_state["dir"], name)
                if os.path.isfile(path) and (name, path) not in found:
                    found.append((name, path))
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(payload.get("components", []))
    return found


async def send(method: str, url: str, token: str, payload: dict, files: list) -> Optional[dict]:
    """POST or PATCH a Components V2 message together with its banner files. On an edit the files replace the
    ones the message had. Returns the message, or None (the reason is logged)."""
    body = dict(payload)
    body["attachments"] = [{"id": n, "filename": name} for n, (name, _) in enumerate(files)]
    form = aiohttp.FormData()
    form.add_field("payload_json", json.dumps(body), content_type="application/json")
    for n, (name, path) in enumerate(files):
        with open(path, "rb") as fh:
            form.add_field(f"files[{n}]", fh.read(), filename=name)
    async with aiohttp.ClientSession() as session:
        async with session.request(method, url, data=form, headers={"Authorization": f"Bot {token}"}) as resp:
            if resp.status not in (200, 201):
                log.error("Panel %s with banner failed %s: %s", method, resp.status, await resp.text())
                return None
            return await resp.json()
