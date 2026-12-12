import html
import io

import discord

import config


def build_html(ticket: dict, messages: list[dict], guild_name: str) -> str:
    rows = []
    for m in messages:
        avatar = html.escape(m["author_avatar"] or "https://cdn.discordapp.com/embed/avatars/0.png")
        badge = '<span class="badge">STAFF</span>' if m["is_staff"] else ""
        content = html.escape(m["content"]).replace("\n", "<br>")
        rows.append(
            f'<div class="msg"><img src="{avatar}" alt="">'
            f'<div><div class="head"><b>{html.escape(m["author_name"])}</b>{badge}'
            f'<span class="time">{m["sent_at"]:%Y-%m-%d %H:%M}</span></div>'
            f'<div class="body">{content}</div></div></div>'
        )
    subject = html.escape(ticket.get("subject") or "No subject")
    return f"""<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ticket #{ticket['ticket_number']:04d} · {html.escape(guild_name)}</title>
<style>
body{{background:#313338;color:#dbdee1;font-family:system-ui,sans-serif;margin:0;padding:24px}}
.wrap{{max-width:900px;margin:auto}}
h1{{font-size:20px;margin:0 0 4px}} .meta{{color:#949ba4;font-size:13px;margin-bottom:24px}}
.msg{{display:flex;gap:12px;padding:8px 0}} .msg img{{width:40px;height:40px;border-radius:50%}}
.head{{display:flex;gap:8px;align-items:baseline}} .time{{color:#949ba4;font-size:12px}}
.badge{{background:#5865f2;color:#fff;font-size:10px;padding:1px 5px;border-radius:3px}}
.body{{white-space:normal;word-break:break-word;margin-top:2px}}
</style></head><body><div class="wrap">
<h1>Ticket #{ticket['ticket_number']:04d}: {subject}</h1>
<div class="meta">{html.escape(guild_name)} · opened {ticket['created_at']:%Y-%m-%d %H:%M} · {len(messages)} messages</div>
{''.join(rows) or '<p>No messages.</p>'}
<div class="meta" style="margin:28px 0 0;text-align:center">Transcript by {config.BRAND_FULL} · {config.TAGLINE}</div>
</div></body></html>"""


def as_file(ticket: dict, messages: list[dict], guild_name: str) -> discord.File:
    data = build_html(ticket, messages, guild_name).encode("utf-8")
    return discord.File(io.BytesIO(data), filename=f"transcript-{ticket['ticket_number']:04d}.html")
