"""
Payment mode: holds the bot while a payment is missing, without turning it off.

Bot Control (the bot's Billing tab, owners only) switches it by writing data/payment-mode.json:
{"on": true, "since": "<ISO time>", "by": "<who>", "message": "<the notice>"}. While it's on, the bot stays online,
but every command, button and form answers with the payment notice, everything else it does pauses, and every message
it ever posted shows the notice (each one is saved first). Turning it off puts every message back as it was.

cogs/payment.py runs it; this file has the parts that don't talk to Discord. The Da Trenches bots have the same system
(src/payment*.js there), so both look and behave alike, except who the notice names: Novel's owner, @wjnq (Da Trenches
names @pmxl).
"""
from __future__ import annotations

import glob
import json
import os
import re
import time
from datetime import datetime, timezone
from urllib.parse import unquote

DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")


def mode_file() -> str:
    """The switch (Bot Control writes it)"""
    return os.path.join(DATA_DIR, "payment-mode.json")


def sweep_dir() -> str:
    """Every message, saved before it changed: one file per channel, deleted once that channel is back"""
    return os.path.join(DATA_DIR, "payment-hold")


def last_dir() -> str:
    """A copy of the last round's files, just in case"""
    return os.path.join(DATA_DIR, "payment-hold-last")


def progress_file() -> str:
    """How far the swap or the put-back is: Bot Control shows it"""
    return os.path.join(DATA_DIR, "payment-progress.json")


DEFAULT_MESSAGE = "Payment was not received. Please contact the bot owner @wjnq for assistance."
# Who the notice says to contact: Novel's owner on Discord. Its "Contact @wjnq" button opens their profile
CONTACT = {"name": "wjnq", "id": "1487764123470008492"}
PRESENCE_TEXT = "⚠️ Payment not received · contact @wjnq"
TITLE = "Payment not received"
COLOR = 0xF59E0B  # amber: stands out next to the bot's own cards
V2 = 1 << 15  # IS_COMPONENTS_V2
EPHEMERAL = 1 << 6
EDITABLE_FLAGS = (1 << 2) | V2  # SUPPRESS_EMBEDS and IS_COMPONENTS_V2: the only flags an edit may set
HELD = "🔒 **On hold:** commands, buttons, panels and logs"
BACK = "✅ **Once it's paid:** everything comes back exactly as it was"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def read_mode() -> dict | None:
    """The switch: {"on": False} when there's no file yet, None when it can't be read (then nothing changes)"""
    try:
        with open(mode_file(), encoding="utf-8-sig") as f:
            j = json.load(f)
    except FileNotFoundError:
        return {"on": False}
    except (OSError, ValueError):
        return None
    return j if isinstance(j, dict) else None


# ── The notice ───────────────────────────────────────────────
# ┃ ## ⚠️ Payment not received                                       [the bot's picture]
# ┃ Payment was not received. Please contact the bot owner **@wjnq** for assistance.
# ┃ ─────────────────────────────────────────────
# ┃ 🔒 **On hold:** commands, buttons, panels and logs
# ┃ ✅ **Once it's paid:** everything comes back exactly as it was
# ┃ -# Novel Management · on hold since <the time payment mode went on>
# ┃ [💬 Contact @wjnq]  (opens their Discord profile)
_HANDLE = re.compile(r"(^|[\s(])(@[\w.]{0,31}\w)(?![\w*])", re.ASCII)


def bold_handles(text) -> str:
    """"@wjnq" in bold, so the contact stands out (names that are bold already stay as they are)"""
    return _HANDLE.sub(r"\1**\2**", str(text))


def names_contact(message: str | None) -> bool:
    """Does the notice name the contact? A text set in Bot Control that names someone else gets no button"""
    pattern = rf"(^|[^\w])@{re.escape(CONTACT['name'])}(?!\w)"
    return re.search(pattern, message or DEFAULT_MESSAGE, re.IGNORECASE | re.ASCII) is not None


def unix(iso) -> int | None:
    if not iso:
        return None
    try:
        return int(datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp())
    except ValueError:
        return None


def contact_row(message: str | None) -> dict | None:
    """The "Contact @wjnq" button (it opens their Discord profile), None when the notice doesn't name them"""
    if not names_contact(message):
        return None
    return {"type": 1, "components": [{"type": 2, "style": 5, "label": f"Contact @{CONTACT['name']}",
                                       "emoji": {"name": "💬", "animated": False},
                                       "url": f"https://discord.com/users/{CONTACT['id']}"}]}


def notice_card(message: str | None = None, *, since=None, icon: str | None = None, brand: str = "Novel") -> dict:
    """The notice as a Components V2 card. since: when payment mode went on; icon: the bot's picture"""
    text = message or DEFAULT_MESSAGE
    head = {"type": 10, "content": f"## ⚠️ {TITLE}\n{bold_handles(text)}"}
    first = ({"type": 9, "components": [head], "accessory": {"type": 11, "media": {"url": icon}, "description": brand}}
             if icon else head)
    t = unix(since)
    footer = f"-# {brand}" + (f" · on hold since <t:{t}:f>" if t else "")
    parts = [first, {"type": 14, "divider": True, "spacing": 1}, {"type": 10, "content": f"{HELD}\n{BACK}\n{footer}"}]
    row = contact_row(text)
    if row:
        parts.append(row)
    return {"type": 17, "accent_color": COLOR, "components": parts}


def notice_message(message: str | None = None, **look) -> dict:
    """The notice as a message body (a new message, an edit, or an interaction's reply data)"""
    return {"components": [notice_card(message, **look)], "flags": V2, "allowed_mentions": {"parse": []}}


def notice_edit(raw: dict, message: str | None = None, *, since=None, icon: str | None = None,
                brand: str = "Novel") -> dict:
    """The edit that swaps a message for the notice: a card on Components V2 messages, an embed on older ones"""
    if (raw.get("flags") or 0) & V2:
        return notice_message(message, since=since, icon=icon, brand=brand)
    text = message or DEFAULT_MESSAGE
    embed = {"color": COLOR, "title": f"⚠️ {TITLE}", "description": bold_handles(text),
             "fields": [{"name": "🔒 On hold", "value": "Commands, buttons, panels and logs", "inline": True},
                        {"name": "✅ Once it's paid", "value": "Everything comes back exactly as it was", "inline": True}]}
    if icon:
        embed["thumbnail"] = {"url": icon}
    embed["footer"] = {"text": brand}
    t = unix(since)
    if t:
        embed["timestamp"] = datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    row = contact_row(text)
    return {"content": "", "embeds": [embed], "components": [row] if row else [], "allowed_mentions": {"parse": []}}


def is_notice(raw: dict | None) -> bool:
    """A message that shows the notice already (it must never be saved as "how it was")"""
    if not raw:
        return False
    return f"⚠️ {TITLE}" in json.dumps([raw.get("components") or [], raw.get("embeds") or []], ensure_ascii=False)


# ── Saving a message, and putting it back ────────────────────
def as_it_was(raw: dict) -> dict:
    """What's needed to put a message back as it was (from Discord's copy of it)"""
    return {
        "flags": raw.get("flags") or 0,
        "content": raw.get("content") or "",
        "embeds": [e for e in raw.get("embeds") or [] if not e.get("type") or e.get("type") == "rich"],  # link previews come back by themselves
        "components": raw.get("components") or [],
        "attachments": [{"id": a.get("id"), "filename": a.get("filename")} for a in raw.get("attachments") or []],
    }


_ATTACHMENT_ID = re.compile(r"/attachments/\d+/(\d+)/")
_ATTACHMENT_NAME = re.compile(r"/attachments/\d+/\d+/([^/?#]+)")


def restore_edit(o: dict, *, links: bool = False) -> dict:
    """
    The edit that puts a saved message back. Not everything Discord sends when a message is read is accepted in an
    edit: component ids go (Discord gives them out) and pictures keep only their link. The message's own files
    (pictures and files the bot uploaded with it) are attachment://name again: they stay on the message while it shows
    the notice (an edit without "attachments" keeps them), and their web links expire after a day or so. links: their
    web links instead, for when Discord can't find a file any more (a file box becomes a line with its link: a file box
    only takes attachment://).
    """
    files = {a.get("id"): a.get("filename") for a in o.get("attachments") or []}

    def ref(url, attachment_id=None):
        aid = attachment_id
        if aid is None:
            m = _ATTACHMENT_ID.search(str(url or ""))
            aid = m.group(1) if m else None
        return f"attachment://{files[aid]}" if aid and aid in files else url

    def own_name(media):
        """The name of the message's own file in a picture or file box (Discord marks those with attachment_id)"""
        if not isinstance(media, dict) or not media.get("attachment_id"):
            return None
        m = _ATTACHMENT_NAME.search(str(media.get("url") or ""))
        if not m:
            return None
        try:
            return unquote(m.group(1), errors="strict")
        except UnicodeDecodeError:
            return m.group(1)

    def media(v):
        name = None if v.get("attachment_id") in files else own_name(v)
        return {"url": f"attachment://{name}" if name and not links else ref(v.get("url"), v.get("attachment_id"))}

    def clean(node):
        if isinstance(node, list):
            return [clean(x) for x in node]
        if not isinstance(node, dict):
            return node
        kind = node.get("type")
        component = isinstance(kind, int) and not isinstance(kind, bool)
        f = node.get("file")
        if (links and kind == 13 and isinstance(f, dict) and f.get("url")
                and not str(f["url"]).startswith("attachment://") and own_name(f)):
            return {"type": 10, "content": f"📎 [{own_name(f)}]({f['url']})"}
        out = {}
        for k, v in node.items():
            if k == "id" and component:
                continue  # a component's id (an emoji's id stays)
            out[k] = media(v) if k in ("media", "file") and isinstance(v, dict) else clean(v)
        if kind == 13:  # a file's name and size are Discord's
            out.pop("name", None)
            out.pop("size", None)
        return out

    flags = (o.get("flags") or 0) & EDITABLE_FLAGS
    if flags & V2:
        return {"components": clean(o.get("components") or []), "flags": flags, "allowed_mentions": {"parse": []}}

    def clean_embed(e):
        out = {k: e[k] for k in ("title", "description", "url", "timestamp", "color", "fields") if e.get(k) is not None}
        a = e.get("author") or {}
        if a.get("name"):
            out["author"] = {"name": a["name"], **({"url": a["url"]} if a.get("url") else {}),
                             **({"icon_url": ref(a["icon_url"])} if a.get("icon_url") else {})}
        ft = e.get("footer") or {}
        if ft.get("text"):
            out["footer"] = {"text": ft["text"], **({"icon_url": ref(ft["icon_url"])} if ft.get("icon_url") else {})}
        if (e.get("image") or {}).get("url"):
            out["image"] = {"url": ref(e["image"]["url"])}
        if (e.get("thumbnail") or {}).get("url"):
            out["thumbnail"] = {"url": ref(e["thumbnail"]["url"])}
        return out

    return {"content": o.get("content") or "", "embeds": [clean_embed(e) for e in o.get("embeds") or []],
            "components": clean(o.get("components") or []), "flags": flags, "allowed_mentions": {"parse": []}}


# ── Files ────────────────────────────────────────────────────
def hold_path(directory: str, key: str, channel_id) -> str:
    return os.path.join(directory, f"{key}-{channel_id}.json")


def files_of(directory: str, key: str) -> list[str]:
    """This bot's saved channel files in a folder"""
    return sorted(glob.glob(os.path.join(glob.escape(directory), f"{key}-*.json")))


def write_json(path: str, data) -> None:
    """All or nothing: a half-written file never replaces a good one"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    for attempt in range(5):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:  # Windows: something is reading it this very moment
            if attempt == 4:
                raise
            time.sleep(0.05 * (attempt + 1))


def remove(path: str) -> None:
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def read_hold(path: str, warn=print) -> dict | None:
    """A saved channel file. A broken one is put aside (renamed .broken-<time>, with a warning) and None comes back"""
    try:
        with open(path, encoding="utf-8") as f:
            j = json.load(f)
        if not isinstance(j, dict) or not isinstance(j.get("messages"), list) or not isinstance(j.get("channelId"), str):
            raise ValueError("not a saved channel")
        return j
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as e:
        aside = f"{path}.broken-{int(time.time() * 1000)}"
        try:
            os.replace(path, aside)
        except OSError:
            pass
        warn(f"{os.path.basename(path)} could not be read ({e}), so it was put aside as {os.path.basename(aside)}")
        return None


class Progress:
    """data/payment-progress.json: how far the swap or the put-back is (Bot Control's Billing tab shows it)"""
    DONE = {"swapping": "swapped", "restoring": "restored"}

    def __init__(self):
        self.phase = None
        self.started = None
        self.finished_at = None
        self.bots: dict[str, dict] = {}

    def track(self, phase: str, key: str) -> dict:
        """This bot's counts (a new phase starts the file afresh)"""
        if self.phase != phase:
            self.phase, self.started, self.bots = phase, now_iso(), {}
        self.finished_at = None
        self.bots[key] = {"total": 0, "done": 0, "already": 0, "failed": 0, "skipped": 0, "channels": 0, "finished": False}
        self.write()
        return self.bots[key]

    def write(self) -> None:
        bots = list(self.bots.values())
        finished = bool(bots) and all(b["finished"] for b in bots)
        if finished and not self.finished_at:
            self.finished_at = now_iso()
        total = {k: sum(b[k] for b in bots) for k in ("total", "done", "already", "failed", "skipped", "channels")}
        try:
            write_json(progress_file(), {"phase": self.DONE[self.phase] if finished else self.phase, **total,
                                         "started": self.started, "updated": now_iso(),
                                         "finished": self.finished_at if finished else None, "bots": self.bots})
        except OSError:
            pass  # it's only there to show how far it is


def drop_stale_progress() -> None:
    """Nothing to put back: a progress file still saying "swapping" is from before, so it goes"""
    try:
        with open(progress_file(), encoding="utf-8") as f:
            phase = json.load(f).get("phase")
    except (OSError, ValueError, AttributeError):
        return
    if phase in ("swapping", "swapped"):
        remove(progress_file())
