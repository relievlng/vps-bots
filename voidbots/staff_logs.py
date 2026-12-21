"""Main-server logs, posted into the staff Discord's MAIN SERVER LOGS channels (2026-12-20).

The Void bot isn't in the staff Discord, so the logs go through webhooks made there. Webhooks can only show
that server's own emojis, so the bot's icons are swapped for the matching ml_* staff emojis.
Settings: C:/voidbots/data/main-logs.json (webhook URLs: secret, never log them).
"""
from __future__ import annotations

import asyncio
import io
import json
import logging
import os
import re
from typing import Optional

import aiohttp

import ui_v2

log = logging.getLogger("staff_logs")

CONF_PATH = os.environ.get("VOID_MAIN_LOGS", "C:/voidbots/data/main-logs.json")
MANAGEMENT_ROLE = "1574422473057763418"          # staff Discord: who gets pinged for raid alerts
NAMES = {                                         # how each log signs its posts
    "raid": "Raid Logs", "messages": "Message Logs", "members": "Member Logs",
    "mod": "Mod Logs", "server": "Server Logs", "voice": "Voice Logs",
}
_conf: Optional[dict] = None
_conf_at = 0.0
_emoji_re = re.compile(r"<a?:([A-Za-z0-9_]+):(\d+)>")


def _load() -> dict:
    global _conf, _conf_at
    try:
        at = os.path.getmtime(CONF_PATH)
        if _conf is None or at != _conf_at:
            with open(CONF_PATH, encoding="utf-8") as f:
                _conf = json.load(f)
            _conf_at = at
    except (OSError, ValueError) as ex:
        if _conf is None:
            log.warning("no staff log settings (%s): main-server logs stay in the main server", ex)
            _conf = {}
    return _conf


def enabled(kind: Optional[str] = None) -> bool:
    hooks = _load().get("webhooks") or {}
    return bool(hooks.get(kind)) if kind else bool(hooks)


def channel_id(kind: str) -> Optional[int]:
    cid = (_load().get("channels") or {}).get(kind)
    return int(cid) if cid else None


def _restyle(text: str) -> str:
    """The bot's own icons -> the staff server's ml_* copies (unknown ones are dropped, not shown as :name:)."""
    staff = _load().get("emojis") or {}
    by_markup = {v: k for k, v in getattr(ui_v2, "_loaded", {}).items()}

    def swap(m: re.Match) -> str:
        whole = m.group(0)
        if whole in staff.values():
            return whole
        stem = by_markup.get(whole) or m.group(1)
        return staff.get(stem) or staff.get(stem.split("_")[-1]) or ""
    return _emoji_re.sub(swap, text)


def _fix(obj):
    if isinstance(obj, str):
        return _restyle(obj)
    if isinstance(obj, list):
        return [_fix(x) for x in obj]
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k == "emoji" and isinstance(v, dict) and v.get("id"):
                staff = _load().get("emojis") or {}
                mk = staff.get(str(v.get("name", "")).split("_")[-1])
                m = _emoji_re.match(mk or "")
                out[k] = {"id": m.group(2), "name": m.group(1)} if m else None
                if out[k] is None:
                    del out[k]
                continue
            out[k] = _fix(v)
        return out
    return obj


_session: Optional[aiohttp.ClientSession] = None


async def _http() -> aiohttp.ClientSession:
    global _session
    if _session is None or _session.closed:
        _session = aiohttp.ClientSession()
    return _session


async def send(kind: str, *cards: ui_v2.Card, ping: bool = False, file: Optional[tuple] = None,
               guild_icon: Optional[str] = None) -> bool:
    """Post cards into the staff log for ``kind``. file = (filename, bytes). True when it went through."""
    url = (_load().get("webhooks") or {}).get(kind)
    if not url or not cards:
        return False
    body = _fix(ui_v2.payload(*cards))
    body["username"] = f"Void Main • {NAMES.get(kind, kind.title())}"
    if guild_icon:
        body["avatar_url"] = guild_icon
    if ping:
        body["components"].insert(0, {"type": 10, "content": f"<@&{MANAGEMENT_ROLE}>"})
        body["allowed_mentions"] = {"roles": [MANAGEMENT_ROLE]}
    target = ui_v2.with_components(url)
    for attempt in range(4):
        try:
            sess = await _http()
            if file:
                form = aiohttp.FormData()
                form.add_field("payload_json", json.dumps(body), content_type="application/json")
                form.add_field("files[0]", io.BytesIO(file[1]), filename=file[0], content_type="text/plain")
                req = sess.post(target, data=form)
            else:
                req = sess.post(target, json=body)
            async with req as resp:
                if resp.status in (200, 204):
                    return True
                if resp.status == 429:
                    await asyncio.sleep(float((await resp.json(content_type=None) or {}).get("retry_after", 1)) + 0.2)
                    continue
                log.warning("staff %s log failed: HTTP %s %s", kind, resp.status, (await resp.text())[:300])
                return False
        except Exception as ex:
            log.warning("staff %s log failed: %s", kind, ex)
            await asyncio.sleep(1 + attempt)
    return False
