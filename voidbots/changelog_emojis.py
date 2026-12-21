"""Uploads the changelog icons to the main and customer Discord as that server's own emojis (added 2026-12-19).

The staff bot posts changelogs there through webhooks, and a webhook can only show emojis of its own server,
so each server gets its own copy in its colour: purple in the main Discord (uploaded by the Void bot), blue in
the customer Discord (by the Void Customer bot). They're named cl_<icon> (cl_bell, cl_crosshair...) and saved
in the changelog_emojis table of the shared database, which the staff bot reads on every post.

Safe to run again: an emoji already in the server is kept, a missing one is uploaded again.
    python changelog_emojis.py
"""
import base64
import json
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ENV_DIR = r"C:\voidbots"
THEME_DIR = os.path.join(HERE, "emojis", "themes")

# The same keys as CL_ICON_KEYS in staff_bot.py
KEYS = ("bell", "sparkles", "bug", "note", "user", "crosshair", "eye", "car", "target", "move", "list",
        "gear", "shield", "key", "ticket", "bolt", "star", "dot")

SERVERS = [
    # target, env file, token name, guild id name, icon set
    ("main", "void.env", "VOID_TOKEN", "VOID_GUILD_ID", "purple"),
    ("customer", "customer.env", "DISCORD_TOKEN", "GUILD_ID", "blue"),
]


def read_env(name: str) -> dict:
    out = {}
    with open(os.path.join(ENV_DIR, name), encoding="utf-8-sig") as fh:
        for line in fh:
            m = re.match(r"\s*([^#=][^=]*)=(.*)", line)
            if m:
                out[m.group(1).strip()] = m.group(2).strip().strip("\"'")
    return out


def call(token: str, method: str, path: str, body=None):
    for _ in range(5):
        req = urllib.request.Request(
            "https://discord.com/api/v10" + path, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": "Bot " + token, "Content-Type": "application/json",
                     "User-Agent": "DiscordBot (voidbots, 1.0)"})
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as ex:
            if ex.code == 429:
                wait = float(json.load(ex).get("retry_after", 5))
                print(f"  rate limited, waiting {wait:.0f}s")
                time.sleep(wait + 0.5)
                continue
            raise
    raise RuntimeError("still rate limited")


def main() -> int:
    sys.path.insert(0, HERE)
    from ui_v2 import ICON_FILES
    shared = read_env("void.env")
    db = sqlite3.connect(shared.get("DB_PATH") or r"C:\voidbots\data\keylock.db")
    db.execute("CREATE TABLE IF NOT EXISTS changelog_emojis (target TEXT NOT NULL, key TEXT NOT NULL,"
               " markup TEXT NOT NULL, PRIMARY KEY (target, key))")
    failed = 0
    for target, env_file, token_name, guild_name, icon_set in SERVERS:
        env = read_env(env_file)
        token, guild = env.get(token_name), env.get(guild_name)
        if not token or not guild:
            print(f"[{target}] skipped: {token_name} or {guild_name} missing in {env_file}")
            failed += 1
            continue
        have = {e["name"]: e for e in call(token, "GET", f"/guilds/{guild}/emojis")}
        print(f"[{target}] guild {guild}, {icon_set} icons")
        for key in KEYS:
            stem = ICON_FILES[key]
            name = f"cl_{key}"
            em = have.get(name)
            if em is None:
                path = os.path.join(THEME_DIR, icon_set, f"{stem}.png")
                if not os.path.isfile(path):
                    path = os.path.join(HERE, "emojis", f"{stem}.png")
                try:
                    with open(path, "rb") as fh:
                        data = base64.b64encode(fh.read()).decode()
                    em = call(token, "POST", f"/guilds/{guild}/emojis",
                              {"name": name, "image": f"data:image/png;base64,{data}"})
                    print(f"  uploaded {name}")
                except Exception as ex:
                    print(f"  could not upload {name}: {ex}")
                    failed += 1
                    continue
            db.execute("INSERT OR REPLACE INTO changelog_emojis (target, key, markup) VALUES (?,?,?)",
                       (target, key, f"<:{name}:{em['id']}>"))
        db.commit()
    print("done" if not failed else f"done, {failed} problem(s)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
