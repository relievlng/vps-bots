"""Edits changelogs already posted into the current changelog look (added 2026-12-19).

Every changelog in the database with saved message ids is drawn again with staff_bot.py's changelog code and
edited in place: the staff copy by the staff bot, the main and customer copies through their webhooks.
An edit never pings anyone again. Changelogs posted before 2026-12-19 16:07 UTC have no saved ids and are
left alone (they were Components V2 cards, which can't be edited into an embed).
    python changelog_refresh.py            every changelog with saved ids
    python changelog_refresh.py 3 5        just these changelog ids
"""
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ENV_DIR = r"C:\voidbots"


def read_env(name: str) -> dict:
    out = {}
    with open(os.path.join(ENV_DIR, name), encoding="utf-8-sig") as fh:
        for line in fh:
            m = re.match(r"\s*([^#=][^=]*)=(.*)", line)
            if m:
                out[m.group(1).strip()] = m.group(2).strip().strip("\"'")
    return out


def call(method: str, url: str, token=None, body=None):
    headers = {"Content-Type": "application/json", "User-Agent": "DiscordBot (voidbots, 1.0)"}
    if token:
        headers["Authorization"] = "Bot " + token
    req = urllib.request.Request(url if url.startswith("http") else "https://discord.com/api/v10" + url,
                                 method=method, headers=headers,
                                 data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.load(resp)


def main(ids) -> int:
    void_env, staff_env = read_env("void.env"), read_env("staff.env")
    os.environ.setdefault("DB_PATH", void_env.get("DB_PATH") or r"C:\voidbots\data\keylock.db")
    sys.path.insert(0, HERE)
    import ui_v2
    import staff_bot as sb
    sb.DB = sb.init_db(os.environ["DB_PATH"])
    sb._cl_schema()
    token = staff_env["DISCORD_TOKEN"]

    # This bot's own icons for the staff copy, found the way ui_v2.sync_emojis names them
    me = call("GET", "/users/@me", token)
    emojis = {e["name"]: e for e in call("GET", f"/applications/{me['id']}/emojis", token).get("items", [])}
    for stem in set(ui_v2.ICON_FILES.values()):
        src = ui_v2._icon_source(stem)
        if src:
            em = emojis.get(f"{stem}_{hashlib.sha1(src[0]).hexdigest()[:6]}")
            if em:
                ui_v2._loaded[stem] = f"<:{stem}:{em['id']}>"

    def who(uid):
        u = call("GET", f"/users/{uid}", token)
        av = (f"https://cdn.discordapp.com/avatars/{u['id']}/{u['avatar']}.png?size=256" if u.get("avatar")
              else None)
        return u.get("global_name") or u["username"], av

    _, staff_av = who(me["id"])
    hooks = {"main": staff_env.get("VOID_MAIN_CHANGELOG_WEBHOOK"), "customer": staff_env.get("CUSTOMER_CHANGELOG_WEBHOOK")}

    rows = sb.DB.execute("SELECT * FROM changelogs ORDER BY id").fetchall()
    failed = 0
    for row in rows:
        if ids and row["id"] not in ids:
            continue
        if not (row["staff_msg_id"] or row["void_msg_id"] or row["customer_msg_id"]):
            continue
        when = datetime.strptime(row["posted_at"], "%Y-%m-%d %H:%M UTC").replace(tzinfo=timezone.utc)
        title = sb._cl_title(row["product"], row["version"] or row["date"], when)

        def embed(key, footer, icon_url):
            t = sb.CL_TARGETS[key]
            return sb._cl_embed(ic=sb._cl_icons(key), title=title, added=row["added"], removed=row["removed"],
                                notes=row["notes"], poster_id=row["posted_by"], color=t["color"], footer=footer,
                                footer_icon=icon_url, when=when).to_dict()

        jobs = []
        if row["staff_msg_id"] and row["staff_channel_id"]:
            jobs.append(("staff", f"/channels/{row['staff_channel_id']}/messages/{row['staff_msg_id']}", token,
                         embed("staff", sb.CL_TARGETS["staff"]["name"], staff_av)))
        for key, col in (("main", "void_msg_id"), ("customer", "customer_msg_id")):
            if row[col] and hooks.get(key):
                _, av = who(sb.CL_TARGETS[key]["bot_id"])
                jobs.append((key, f"{hooks[key].split('?')[0]}/messages/{row[col]}", None, embed(key, sb.CL_TARGETS[key]["name"], av)))
        for key, url, tok, emb in jobs:
            try:
                call("PATCH", url, tok, {"embeds": [emb], "allowed_mentions": {"parse": []}})
                print(f"changelog {row['id']}: {key} edited")
            except urllib.error.HTTPError as ex:
                print(f"changelog {row['id']}: {key} failed ({ex.code}: {ex.read()[:200]!r})")
                failed += 1
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main({int(x) for x in sys.argv[1:] if x.isdigit()}))
