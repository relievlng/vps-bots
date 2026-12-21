"""Ticket reviews (added 2026-12-20), used by the main bot and the customer bot.

When a ticket closes, its opener gets a DM asking them to rate it:
  * the staff member who helped them (a pick list of the staff who wrote in the ticket), 1 to 5 stars;
  * each Void product they really bought (a payment or a licence on their Discord ID: a verified purchase),
    once per product, 1 to 5 stars.
Either can come with an optional comment. Reviews are posted in the main server's #staff-feedback and
#product-feedback through two webhooks kept in reviews.env next to the database (not in webhooks.env, which the
staff bot's /setup rewrites). The webhook URLs are secrets: they are never logged.
"""
from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
from datetime import datetime, timezone
from typing import Iterable, Optional

import aiohttp
import discord

import ui_v2

log = logging.getLogger("reviews")

PRODUCTS = {"public": "Public Bypass", "private": "Private Bypass", "group": "Group Bypass"}
GOLD = 0xF5C542
_cfg = {"db": None, "source": "", "server": "", "logo": None}


def _db() -> sqlite3.Connection:
    conn = sqlite3.connect(_cfg["db"], timeout=10, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def stars_text(n: int) -> str:
    return "⭐" * n + f"  `{n}/5`"


def setup(bot: discord.Client, *, db_path: str, source: str, server_name: str, logo_url: Optional[str] = None):
    """Call once at startup: makes the tables and registers the buttons (they keep working after a restart)."""
    _cfg.update(db=db_path, source=source, server=server_name, logo=logo_url or None)
    with _db() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS review_prompts (
            ticket_id   INTEGER PRIMARY KEY,
            source      TEXT,
            server      TEXT,
            discord_id  TEXT NOT NULL,
            ticket_num  TEXT,
            category    TEXT,
            staff       TEXT NOT NULL DEFAULT '[]',
            products    TEXT NOT NULL DEFAULT '[]',
            picked      TEXT,
            created_at  TEXT NOT NULL)""")
        c.execute("""CREATE TABLE IF NOT EXISTS reviews (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            ticket_id   INTEGER,
            source      TEXT,
            discord_id  TEXT NOT NULL,
            kind        TEXT NOT NULL,
            target      TEXT NOT NULL,
            target_name TEXT,
            stars       INTEGER NOT NULL,
            comment     TEXT,
            created_at  TEXT NOT NULL,
            posted      INTEGER NOT NULL DEFAULT 0)""")
    bot.add_dynamic_items(PickStaff, StaffStars, ProductStars)


# ─── WHO AND WHAT CAN BE RATED ────────────────────────────────────────────────

def owned_products(discord_id) -> list:
    """Products this Discord ID really bought: a payment on record or a licence (not banned)."""
    did = str(discord_id)
    with _db() as c:
        got = {str(r[0] or "").lower() for r in c.execute("SELECT product FROM payments WHERE discord_id = ?", (did,))}
        got |= {str(r[0] or "").lower() for r in c.execute(
            "SELECT product FROM users WHERE discord_id = ? AND status != 'banned'", (did,))}
    return [p for p in PRODUCTS if p in got]


def _reviewed_products(discord_id) -> set:
    with _db() as c:
        return {r[0] for r in c.execute("SELECT target FROM reviews WHERE discord_id = ? AND kind = 'product'",
                                        (str(discord_id),))}


def staff_from_messages(messages: Iterable[discord.Message], opener_id: int, is_staff, extra=()) -> list:
    """[(id, name)] of the staff who wrote in the ticket, in the order they first wrote, then any `extra`
    members (who claimed or closed it). `is_staff(member)` says who counts as staff."""
    out, seen = [], {int(opener_id)}
    for m in [getattr(msg, "author", None) for msg in messages] + list(extra):
        if m is None or getattr(m, "bot", False) or m.id in seen:
            continue
        if isinstance(m, discord.Member) and is_staff(m):
            seen.add(m.id)
            out.append((str(m.id), m.display_name))
    return out[:25]


# ─── THE DM ───────────────────────────────────────────────────────────────────

def _prompt(ticket_id: int):
    with _db() as c:
        return c.execute("SELECT * FROM review_prompts WHERE ticket_id = ?", (int(ticket_id),)).fetchone()


def _done(ticket_id: int, discord_id) -> dict:
    """{('staff', staff_id) or ('product', product): stars} already given for this ticket (products: ever)."""
    with _db() as c:
        rows = c.execute("SELECT kind, target, stars FROM reviews WHERE (ticket_id = ? AND kind = 'staff') "
                         "OR (discord_id = ? AND kind = 'product')", (int(ticket_id), str(discord_id))).fetchall()
    return {(r["kind"], r["target"]): r["stars"] for r in rows}


def build_view(ticket_id: int) -> Optional[discord.ui.LayoutView]:
    p = _prompt(ticket_id)
    if p is None:
        return None
    staff = json.loads(p["staff"] or "[]")
    products = json.loads(p["products"] or "[]")
    done = _done(ticket_id, p["discord_id"])
    staff_done = next(((t, s) for (k, t), s in done.items() if k == "staff"), None)

    head = (f"### {ui_v2.icon('star') if ui_v2.has_icon('star') else ''}Rate your ticket\n"
            f"Ticket **#{p['ticket_num']}** · {p['category']} · {p['server']}\n"
            "Thanks for coming to Void. Tell us how we did: your rating is posted in the Void server.")
    parts: list = [discord.ui.TextDisplay(head)]

    if staff:
        parts.append(discord.ui.Separator())
        if staff_done:
            name = next((n for i, n in staff if i == staff_done[0]), "staff")
            parts.append(discord.ui.TextDisplay(f"**Staff** {ui_v2.icon('ok')}You rated **{name}** "
                                                f"{stars_text(staff_done[1])}"))
        else:
            if len(staff) == 1:
                parts.append(discord.ui.TextDisplay(f"**Staff** How was **{staff[0][1]}**?"))
            else:
                parts.append(discord.ui.TextDisplay("**Staff** Pick who helped you, then pick a rating."))
                parts.append(discord.ui.ActionRow(PickStaff(ticket_id)))
            parts.append(discord.ui.ActionRow(*[StaffStars(ticket_id, n) for n in range(1, 6)]))

    for prod in products:
        parts.append(discord.ui.Separator())
        label = PRODUCTS.get(prod, prod)
        if ("product", prod) in done:
            parts.append(discord.ui.TextDisplay(f"**{label}** {ui_v2.icon('ok')}You rated it "
                                                f"{stars_text(done[('product', prod)])}"))
        else:
            parts.append(discord.ui.TextDisplay(f"**{label}** · verified purchase\nHow is it working for you?"))
            parts.append(discord.ui.ActionRow(*[ProductStars(ticket_id, prod, n) for n in range(1, 6)]))

    view = discord.ui.LayoutView(timeout=None)
    view.add_item(discord.ui.Container(*parts, accent_colour=GOLD))
    return view


async def send_prompt(user: discord.abc.User, *, ticket_id: int, ticket_num: str, category: str,
                      staff: list, product: Optional[str] = None) -> bool:
    """DM `user` the review card for a ticket that just closed. `product`: the ticket's product, if it has one
    (then only that one is offered). Returns True if the DM went out."""
    try:
        products = owned_products(user.id)
        if product and str(product).lower() in products:
            products = [str(product).lower()]
        products = [p for p in products if p not in _reviewed_products(user.id)]
        if not staff and not products:
            return False
        with _db() as c:
            c.execute("INSERT OR REPLACE INTO review_prompts (ticket_id, source, server, discord_id, ticket_num, "
                      "category, staff, products, picked, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                      (int(ticket_id), _cfg["source"], _cfg["server"], str(user.id), str(ticket_num),
                       category, json.dumps(staff), json.dumps(products),
                       staff[0][0] if len(staff) == 1 else None, _now()))
        await user.send(view=build_view(ticket_id), allowed_mentions=discord.AllowedMentions.none())
        log.info("Review card sent to %s for ticket #%s (%d staff, products %s)",
                 user.id, ticket_num, len(staff), products)
        return True
    except discord.Forbidden:
        log.info("Review card: %s has DMs off", user.id)
    except Exception as ex:
        log.warning("Review card for ticket %s failed: %s", ticket_id, ex)
    return False


# ─── BUTTONS AND THE PICK LIST ────────────────────────────────────────────────

async def _check_owner(interaction: discord.Interaction, ticket_id: int):
    p = _prompt(ticket_id)
    if p is None or str(interaction.user.id) != p["discord_id"]:
        await interaction.response.send_message("This review isn't yours, or it has expired.", ephemeral=True)
        return None
    return p


class PickStaff(discord.ui.DynamicItem[discord.ui.Select], template=r"rv:pick:(?P<tid>\d+)"):
    def __init__(self, ticket_id: int):
        p = _prompt(ticket_id)
        staff = json.loads(p["staff"]) if p else []
        picked = p["picked"] if p else None
        opts = [discord.SelectOption(label=n[:100], value=i, default=(i == picked)) for i, n in staff] or \
               [discord.SelectOption(label="Nobody", value="0")]
        super().__init__(discord.ui.Select(custom_id=f"rv:pick:{ticket_id}", placeholder="Who helped you?",
                                           options=opts, min_values=1, max_values=1))
        self.ticket_id = ticket_id

    @classmethod
    async def from_custom_id(cls, interaction, item, match: re.Match):
        return cls(int(match["tid"]))

    async def callback(self, interaction: discord.Interaction):
        if await _check_owner(interaction, self.ticket_id) is None:
            return
        with _db() as c:
            c.execute("UPDATE review_prompts SET picked = ? WHERE ticket_id = ?", (self.item.values[0], self.ticket_id))
        await interaction.response.edit_message(view=build_view(self.ticket_id))


class StaffStars(discord.ui.DynamicItem[discord.ui.Button], template=r"rv:s:(?P<tid>\d+):(?P<n>[1-5])"):
    def __init__(self, ticket_id: int, n: int):
        super().__init__(discord.ui.Button(label=str(n), emoji="⭐", custom_id=f"rv:s:{ticket_id}:{n}",
                                           style=discord.ButtonStyle.success if n >= 4 else discord.ButtonStyle.secondary))
        self.ticket_id, self.n = ticket_id, n

    @classmethod
    async def from_custom_id(cls, interaction, item, match: re.Match):
        return cls(int(match["tid"]), int(match["n"]))

    async def callback(self, interaction: discord.Interaction):
        p = await _check_owner(interaction, self.ticket_id)
        if p is None:
            return
        staff = dict(json.loads(p["staff"] or "[]"))
        if not p["picked"] or p["picked"] not in staff:
            await interaction.response.send_message("Pick who helped you first, then pick a rating.", ephemeral=True)
            return
        if any(k == "staff" for k, _ in _done(self.ticket_id, p["discord_id"])):
            await interaction.response.send_message("You've already rated this ticket.", ephemeral=True)
            return
        await interaction.response.send_modal(ReviewModal(self.ticket_id, "staff", p["picked"], staff[p["picked"]], self.n))


class ProductStars(discord.ui.DynamicItem[discord.ui.Button], template=r"rv:p:(?P<tid>\d+):(?P<prod>[a-z]+):(?P<n>[1-5])"):
    def __init__(self, ticket_id: int, product: str, n: int):
        super().__init__(discord.ui.Button(label=str(n), emoji="⭐", custom_id=f"rv:p:{ticket_id}:{product}:{n}",
                                           style=discord.ButtonStyle.success if n >= 4 else discord.ButtonStyle.secondary))
        self.ticket_id, self.product, self.n = ticket_id, product, n

    @classmethod
    async def from_custom_id(cls, interaction, item, match: re.Match):
        return cls(int(match["tid"]), match["prod"], int(match["n"]))

    async def callback(self, interaction: discord.Interaction):
        p = await _check_owner(interaction, self.ticket_id)
        if p is None:
            return
        if self.product not in owned_products(interaction.user.id):
            await interaction.response.send_message("Only people who bought it can rate it.", ephemeral=True)
            return
        if self.product in _reviewed_products(interaction.user.id):
            await interaction.response.send_message("You've already rated this product.", ephemeral=True)
            return
        await interaction.response.send_modal(
            ReviewModal(self.ticket_id, "product", self.product, PRODUCTS.get(self.product, self.product), self.n))


class ReviewModal(discord.ui.Modal):
    def __init__(self, ticket_id: int, kind: str, target: str, target_name: str, n: int):
        super().__init__(title=f"{n}/5 for {target_name}"[:45], timeout=900)
        self.ticket_id, self.kind, self.target, self.target_name, self.n = ticket_id, kind, target, target_name, n
        self.comment = discord.ui.TextInput(label="Anything to add? (optional)", style=discord.TextStyle.paragraph,
                                            required=False, max_length=500,
                                            placeholder="What went well, or what we could do better")
        self.add_item(self.comment)

    async def on_submit(self, interaction: discord.Interaction):
        p = _prompt(self.ticket_id)
        if p is None or str(interaction.user.id) != p["discord_id"]:
            await interaction.response.send_message("This review has expired.", ephemeral=True)
            return
        done = _done(self.ticket_id, p["discord_id"])
        if (self.kind == "staff" and any(k == "staff" for k, _ in done)) or (self.kind, self.target) in done:
            await interaction.response.send_message("You've already rated that.", ephemeral=True)
            return
        comment = (self.comment.value or "").strip()
        with _db() as c:
            cur = c.execute("INSERT INTO reviews (ticket_id, source, discord_id, kind, target, target_name, stars, "
                            "comment, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
                            (self.ticket_id, p["source"], p["discord_id"], self.kind, self.target, self.target_name,
                             self.n, comment, _now()))
            rid = cur.lastrowid
        await interaction.response.edit_message(view=build_view(self.ticket_id))
        await interaction.followup.send(f"{ui_v2.icon('ok')}Thanks! Your review is posted in the Void server.",
                                        ephemeral=True)
        ok = await post_review(p, self.kind, self.target, self.target_name, self.n, comment, interaction.user)
        if ok:
            with _db() as c:
                c.execute("UPDATE reviews SET posted = 1 WHERE id = ?", (rid,))
        log.info("Review: %s gave %s %s %d/5 (ticket #%s, posted=%s)",
                 interaction.user.id, self.kind, self.target, self.n, p["ticket_num"], ok)


# ─── POSTING IN THE MAIN SERVER ───────────────────────────────────────────────

def _hooks() -> dict:
    path = os.path.join(os.path.dirname(_cfg["db"] or "."), "reviews.env")
    out = {}
    try:
        for line in open(path, encoding="utf-8-sig"):
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out


def review_card(kind: str, target: str, target_name: str, n: int, comment: str, user, ticket_num: str,
                category: str, verified: bool) -> ui_v2.Card:
    who = f"{user.mention} `{user.name}`"
    if kind == "staff":
        title, first = "Staff Review", f"**Staff** <@{target}> `{target_name}`"
    else:
        title, first = "Product Review", f"**Product** {target_name}"
    lines = [first, f"**Rating** {stars_text(n)}",
             f"**From** {who}" + (f" · {ui_v2.icon('verify')}Verified purchase" if verified else ""),
             f"**Ticket** #{ticket_num} · {category}"]
    if comment:
        lines.append("\n" + "\n".join("> " + l for l in comment.splitlines() if l.strip()))
    card = ui_v2.Card(title, "\n".join(lines), color=GOLD, icon="star" if ui_v2.has_icon("star") else None)
    av = getattr(getattr(user, "display_avatar", None), "url", None)
    if av:
        card.set_thumbnail(url=str(av))
    return card


async def post_review(prompt, kind, target, target_name, n, comment, user) -> bool:
    url = _hooks().get("REVIEW_WEBHOOK_STAFF" if kind == "staff" else "REVIEW_WEBHOOK_PRODUCT")
    if not url:
        log.warning("Review not posted: no %s webhook in reviews.env", kind)
        return False
    verified = bool(owned_products(user.id))
    card = review_card(kind, target, target_name, n, comment, user, prompt["ticket_num"], prompt["category"], verified)
    return await ui_v2.post_webhook(url, card, username="Void Reviews")   # the webhook has the Void logo
