import asyncio
import logging
import re

import discord
from discord import app_commands, ui
from discord.ext import commands

import config
from database.db import db
from utils import transcript
from utils.gate import allowed
from utils import icons
from utils.guildsettings import color
from utils.ui import attachment, card, link, notice, row

log = logging.getLogger("tickets")

PRIORITY_EMOJI = {"low": "🟢", "normal": "🔵", "high": "🟠", "urgent": "🔴"}  # web dashboard only
PRIORITY_CHOICES = [app_commands.Choice(name=p.capitalize(), value=p) for p in PRIORITY_EMOJI]


def priority_icon(priority: str) -> str:
    return icons.t(f"dot_{priority}")
NO_PINGS = discord.AllowedMentions.none()


def tickets_cog(client: discord.Client) -> "Tickets":
    return client.get_cog("Tickets")


# ─── Opening ────────────────────────────────────────────────────────────────
class OpenTicketModal(ui.Modal):
    subject = ui.TextInput(label="Subject", max_length=100, placeholder="Short summary of your issue")
    details = ui.TextInput(label="Details", style=discord.TextStyle.paragraph, max_length=1500,
                           required=False, placeholder="Anything that helps staff help you faster")

    def __init__(self, category: dict | None):
        super().__init__(title=f"Open ticket: {category['name']}" if category else "Open a ticket")
        self.category = category

    async def on_submit(self, interaction: discord.Interaction):
        await interaction.response.defer(ephemeral=True, thinking=True)
        target, error = await tickets_cog(interaction.client).open_ticket(
            interaction.user, self.category, self.subject.value, self.details.value)
        if error:
            return await interaction.followup.send(view=notice(error, "bad"), ephemeral=True)
        if isinstance(target, str):  # website ticket: target is its URL
            return await interaction.followup.send(view=notice(
                "Your ticket is open. Staff will reply on the website, and you'll get a DM when they do.", "ok",
                rows=[row(link("Open ticket", target, icons.e("link")))]), ephemeral=True)
        await interaction.followup.send(view=notice(
            f"Your ticket is open: {target.mention}", "ok", rows=[row(link("Go to ticket", target.jump_url, icons.e("ticket")))]),
            ephemeral=True)


def web_mode(settings: dict | None) -> bool:
    return bool(settings) and settings.get("ticket_mode") == "web"


def ticket_url(ticket: dict) -> str:
    """Where the member sees their ticket on the website."""
    return f"{config.SITE_URL}/support/{ticket['guild_id']}/ticket/{ticket['id']}"


def ticket_ref(ticket: dict) -> str:
    return f"<#{ticket['channel_id']}>" if ticket.get("channel_id") else f"[#{ticket['ticket_number']:04d}]({ticket_url(ticket)})"


async def open_error(guild_id: int, user_id: int, settings: dict | None) -> str | None:
    """Why this member can't open a ticket right now, or None."""
    if not settings or (not web_mode(settings) and not settings["ticket_category"]):
        return "Tickets aren't set up yet. An admin needs to run `/setup tickets`."
    open_tickets = await db.get_open_ticket_for_user(guild_id, user_id)
    if settings["max_open_tickets"] and len(open_tickets) >= settings["max_open_tickets"]:
        return f"You already have {len(open_tickets)} open tickets: " + " ".join(ticket_ref(t) for t in open_tickets)
    return None


async def start_open_flow(interaction: discord.Interaction, category_id: int | None):
    if not await allowed(interaction, "tickets"):
        return
    settings = await db.get_guild(interaction.guild_id)
    if error := await open_error(interaction.guild_id, interaction.user.id, settings):
        return await interaction.response.send_message(
            view=notice(error, "bad" if "set up" in error else "warn"), ephemeral=True)
    category = await db.get_category(category_id) if category_id else None
    if category and category["guild_id"] != interaction.guild_id:
        category = None
    await interaction.response.send_modal(OpenTicketModal(category))


def panel_options(categories: list[dict]) -> list[discord.SelectOption]:
    return [
        discord.SelectOption(label=c["name"], value=str(c["id"]), emoji=c["emoji"],
                             description=(c["description"] or None) and c["description"][:100])
        for c in categories
    ][:25] or [discord.SelectOption(label="General support", value="0", emoji=icons.e("ticket"))]


class PanelSelect(ui.DynamicItem[ui.Select], template=r"ticket:panel_select"):
    """Persistent ticket-type dropdown. Works on both new (V2) and old (embed) panels."""

    def __init__(self, options: list[discord.SelectOption], placeholder: str = "Choose a ticket type…"):
        super().__init__(ui.Select(placeholder=placeholder, options=options, custom_id="ticket:panel_select"))

    @classmethod
    async def from_custom_id(cls, interaction, item: ui.Select, match):
        return cls(item.options or panel_options([]), item.placeholder or "Choose a ticket type…")

    async def callback(self, interaction: discord.Interaction):
        value = int(self.item.values[0])
        await start_open_flow(interaction, value or None)
        # Re-send the same layout so the dropdown resets and the option can be picked again
        try:
            await interaction.message.edit(view=self.view)
        except discord.HTTPException:
            pass


# ─── In-ticket controls ─────────────────────────────────────────────────────
class CloseReasonModal(ui.Modal, title="Close ticket"):
    reason = ui.TextInput(label="Reason", required=False, max_length=300, placeholder="Resolved")

    async def on_submit(self, interaction: discord.Interaction):
        cog = tickets_cog(interaction.client)
        ticket = await db.get_ticket_by_channel(interaction.channel_id)
        if not ticket or ticket["status"] == "closed":
            return await interaction.response.send_message(view=notice("This ticket is already closed.", "bad"),
                                                           ephemeral=True)
        await interaction.response.send_message(view=notice(f"Closing ticket… ({interaction.user.mention})", icon="lock"),
                                                allowed_mentions=NO_PINGS)
        await cog.close_ticket(ticket, interaction.user, self.reason.value or None)


class ClaimButton(ui.DynamicItem[ui.Button], template=r"ticket:claim"):
    def __init__(self):
        super().__init__(ui.Button(label="Claim", emoji=icons.e("claim_w"), style=discord.ButtonStyle.primary,
                                   custom_id="ticket:claim"))

    @classmethod
    async def from_custom_id(cls, interaction, item, match):
        return cls()

    async def callback(self, interaction: discord.Interaction):
        cog = tickets_cog(interaction.client)
        ticket = await db.get_ticket_by_channel(interaction.channel_id)
        if not ticket:
            return await interaction.response.defer()
        if not await cog.is_staff(interaction.user, ticket):
            return await interaction.response.send_message(view=notice("Only staff can claim tickets.", "bad"),
                                                           ephemeral=True)
        if ticket["assigned_to"]:
            return await interaction.response.send_message(
                view=notice(f"Already claimed by <@{ticket['assigned_to']}>.", "warn"), ephemeral=True)
        if not await allowed(interaction, "tickets"):
            return
        await cog.assign(ticket, interaction.user)
        await interaction.response.send_message(view=notice(f"{interaction.user.mention} claimed this ticket.", "ok", icon="claim"),
                                                allowed_mentions=NO_PINGS)


class CloseButton(ui.DynamicItem[ui.Button], template=r"ticket:close"):
    def __init__(self):
        super().__init__(ui.Button(label="Close", emoji=icons.e("lock_w"), style=discord.ButtonStyle.danger,
                                   custom_id="ticket:close"))

    @classmethod
    async def from_custom_id(cls, interaction, item, match):
        return cls()

    async def callback(self, interaction: discord.Interaction):
        ticket = await db.get_ticket_by_channel(interaction.channel_id)
        if not ticket:
            return await interaction.response.defer()
        cog = tickets_cog(interaction.client)
        if interaction.user.id != ticket["creator_id"] and not await cog.is_staff(interaction.user, ticket):
            return await interaction.response.send_message(view=notice("You can't close this ticket.", "bad"),
                                                           ephemeral=True)
        await interaction.response.send_modal(CloseReasonModal())


STAR_WORDS = {1: "Poor", 2: "Okay", 3: "Good", 4: "Great", 5: "Amazing"}


def stars_text(n: int) -> str:
    return "★" * n + "☆" * (5 - n)


def took(seconds: float) -> str:
    minutes = max(1, int(seconds // 60))
    if minutes < 60:
        return f"{minutes}m"
    hours, minutes = divmod(minutes, 60)
    if hours < 24:
        return f"{hours}h {minutes}m" if minutes else f"{hours}h"
    days, hours = divmod(hours, 24)
    return f"{days}d {hours}h" if hours else f"{days}d"


def closed_dm(ticket: dict, guild: discord.Guild | None, settings: dict, file_name: str | None) -> ui.LayoutView:
    """The DM a member gets when their ticket closes. Rating is built in and the card updates once they rate."""
    guild_name = guild.name if guild else "the server"
    head = (f"### {icons.t('lock')} Ticket #{ticket['ticket_number']:04d} closed\n"
            f"Your ticket in **{guild_name}** is closed. Thanks for reaching out.")
    c = ui.Container(accent_colour=color(settings))
    if guild and guild.icon:
        c.add_item(ui.Section(ui.TextDisplay(head), accessory=ui.Thumbnail(guild.icon.url)))
    else:
        c.add_item(ui.TextDisplay(head))
    c.add_item(ui.Separator())

    handled = ticket["assigned_to"] or (ticket["closed_by"] if ticket["closed_by"] != ticket["creator_id"] else None)
    lines = [f"**Subject**\n{ticket['subject'] or 'No subject'}"]
    if ticket.get("category_name"):
        lines.append(f"**Type** · {ticket['category_name']}")
    if handled:
        lines.append(f"**Handled by** · <@{handled}>")
    closer = "You" if ticket["closed_by"] == ticket["creator_id"] else f"<@{ticket['closed_by']}>"
    lines.append(f"**Closed by** · {closer}")
    if ticket["close_reason"]:
        lines.append(f"**Reason** · {ticket['close_reason'][:300]}")
    if ticket["created_at"] and ticket["closed_at"]:
        lines.append(f"**Open for** · {took((ticket['closed_at'] - ticket['created_at']).total_seconds())}")
    c.add_item(ui.TextDisplay("\n".join(lines)))
    if file_name:
        c.add_item(ui.File(f"attachment://{file_name}"))

    if ticket["rating"]:
        c.add_item(ui.Separator())
        review = f"\n> {ticket['review'][:500]}" if ticket.get("review") else ""
        c.add_item(ui.TextDisplay(f"**Your rating** · {stars_text(ticket['rating'])} {STAR_WORDS[ticket['rating']]}"
                                  f"{review}\n-# Thanks for the feedback."))
    elif settings.get("ticket_ratings"):
        c.add_item(ui.Separator())
        c.add_item(ui.TextDisplay("**How did we do?**\nPick a rating. You can add a short review after.\n"
                                  "-# Written reviews can be shown on our website with your Discord name."))
        c.add_item(row(*(RatingButton(ticket["id"], n, in_card=True) for n in range(1, 6))))
    if not ticket["channel_id"]:
        c.add_item(row(link("View conversation", ticket_url(ticket), icons.e("link"))))
    c.add_item(ui.TextDisplay(f"-# {config.BRAND_FULL} · {config.TAGLINE}"))
    view = ui.LayoutView(timeout=None)
    view.add_item(c)
    return view


class ReviewModal(ui.Modal):
    review = ui.TextInput(label="Review (optional)", style=discord.TextStyle.paragraph, required=False,
                          max_length=500, placeholder="What went well, or what could be better?")

    def __init__(self, ticket_id: int, stars: int, in_card: bool):
        super().__init__(title=f"{stars_text(stars)}  {STAR_WORDS[stars]}")
        self.ticket_id, self.stars, self.in_card = ticket_id, stars, in_card

    async def on_submit(self, interaction: discord.Interaction):
        ticket = await db.get_ticket(self.ticket_id)
        if not ticket or ticket["creator_id"] != interaction.user.id or ticket["status"] != "closed":
            return await interaction.response.send_message(view=notice("You can't rate this ticket.", "bad"),
                                                           ephemeral=True)
        user = interaction.user
        await db.save_review(ticket["id"], self.stars, self.review.value, user.display_name, user.display_avatar.url)
        ticket = await db.get_ticket(ticket["id"])
        msg = interaction.message
        if self.in_card and msg:  # the close card itself: redraw it with the rating in place of the buttons
            settings = await db.get_guild(ticket["guild_id"]) or {}
            file_name = msg.attachments[0].filename if msg.attachments else None
            return await interaction.response.edit_message(
                view=closed_dm(ticket, interaction.client.get_guild(ticket["guild_id"]), settings, file_name))
        text = f"Thanks for the feedback. You rated this ticket {stars_text(self.stars)}."
        if msg and msg.flags.components_v2:  # older separate rating messages
            await interaction.response.edit_message(view=notice(text, "ok"))
        else:  # rating prompts sent before the switch to Components V2
            await interaction.response.edit_message(content=text, view=None)


class RatingButton(ui.DynamicItem[ui.Button], template=r"ticket:rate:(?P<tid>\d+):(?P<n>[1-5])(?P<card>:c)?"):
    def __init__(self, ticket_id: int, stars: int, in_card: bool = False):
        super().__init__(ui.Button(label="★" * stars, style=discord.ButtonStyle.secondary,
                                   custom_id=f"ticket:rate:{ticket_id}:{stars}" + (":c" if in_card else "")))
        self.ticket_id, self.stars, self.in_card = ticket_id, stars, in_card

    @classmethod
    async def from_custom_id(cls, interaction, item, match: re.Match):
        return cls(int(match["tid"]), int(match["n"]), bool(match["card"]))

    async def callback(self, interaction: discord.Interaction):
        ticket = await db.get_ticket(self.ticket_id)
        if not ticket or ticket["creator_id"] != interaction.user.id:
            return await interaction.response.send_message(view=notice("You can't rate this ticket.", "bad"),
                                                           ephemeral=True)
        if ticket["rating"] and self.in_card:
            return await interaction.response.send_message(view=notice("You've already rated this ticket.", "warn"),
                                                           ephemeral=True)
        await interaction.response.send_modal(ReviewModal(self.ticket_id, self.stars, self.in_card))


# ─── Cog ────────────────────────────────────────────────────────────────────
class Tickets(commands.Cog):
    ticket = app_commands.Group(name="ticket", description="Ticket commands", guild_only=True)
    admin = app_commands.Group(name="ticketadmin", description="Manage the ticket system", guild_only=True,
                               default_permissions=discord.Permissions(manage_guild=True))

    def __init__(self, bot: commands.Bot):
        self.bot = bot
        self.channels: dict[int, int] = {}  # open ticket channel_id -> ticket id
        bot.add_dynamic_items(PanelSelect, ClaimButton, CloseButton, RatingButton)

    async def cog_load(self):
        rows = await db.fetchall("SELECT id, channel_id FROM tickets WHERE status != 'closed' AND channel_id IS NOT NULL")
        self.channels = {r["channel_id"]: r["id"] for r in rows}

    # ─── Helpers (also used by the web dashboard) ───────────────────────────
    async def staff_role_ids(self, ticket_or_guild_id) -> set[int]:
        guild_id = ticket_or_guild_id["guild_id"] if isinstance(ticket_or_guild_id, dict) else ticket_or_guild_id
        settings = await db.get_guild(guild_id)
        ids = {settings["support_role"]} if settings and settings["support_role"] else set()
        if isinstance(ticket_or_guild_id, dict) and ticket_or_guild_id.get("category_id"):
            cat = await db.get_category(ticket_or_guild_id["category_id"])
            if cat and cat["support_role"]:
                ids.add(cat["support_role"])
        return ids

    async def is_staff(self, member: discord.Member, ticket: dict | None = None) -> bool:
        if member.guild_permissions.manage_guild:
            return True
        roles = await self.staff_role_ids(ticket or member.guild.id)
        if ticket is None:
            roles |= {c["support_role"] for c in await db.get_categories(member.guild.id) if c["support_role"]}
        return any(r.id in roles for r in member.roles)

    async def open_ticket(self, user: discord.Member, category: dict | None, subject: str,
                          details: str) -> tuple[discord.TextChannel | str | None, str | None]:
        """Returns (channel, None) in Discord mode, (url, None) in website mode, or (None, error)."""
        guild = user.guild
        settings = await db.get_guild(guild.id)
        if web_mode(settings):
            return await self._open_web(user, category, subject, details, settings)
        parent = guild.get_channel(settings["ticket_category"] or 0)
        if not isinstance(parent, discord.CategoryChannel):
            return None, "The ticket category no longer exists. Ask an admin to re-run `/setup tickets`."

        role_ids = {settings["support_role"]} if settings["support_role"] else set()
        if category and category["support_role"]:
            role_ids.add(category["support_role"])
        overwrites = {
            guild.default_role: discord.PermissionOverwrite(view_channel=False),
            guild.me: discord.PermissionOverwrite(view_channel=True, send_messages=True, manage_channels=True,
                                                  manage_messages=True, read_message_history=True,
                                                  embed_links=True, attach_files=True),
            user: discord.PermissionOverwrite(view_channel=True, send_messages=True, attach_files=True,
                                              read_message_history=True, embed_links=True),
        }
        roles = [r for r in (guild.get_role(i) for i in role_ids) if r]
        for role in roles:
            overwrites[role] = discord.PermissionOverwrite(view_channel=True, send_messages=True, attach_files=True,
                                                           read_message_history=True, manage_messages=True)

        number = await db.next_ticket_number(guild.id)
        name = (settings["ticket_name_format"] or "ticket-{number}") \
            .replace("{number}", f"{number:04d}") \
            .replace("{username}", user.name) \
            .replace("{type}", category["name"] if category else "general")
        try:
            channel = await parent.create_text_channel(
                name[:90], overwrites=overwrites,
                topic=f"Ticket #{number:04d} by {user}: {subject}"[:1024],
                reason=f"Ticket opened by {user}",
            )
        except discord.Forbidden:
            return None, "I don't have permission to create channels in the ticket category."

        ticket_id = await db.create_ticket(number, guild.id, channel.id, user.id,
                                           category["id"] if category else None, subject, "normal")
        self.channels[channel.id] = ticket_id

        emoji = category["emoji"] if category else icons.t("ticket")
        fields = [("Opened by", user.mention),
                  ("Type", category["name"] if category else "General"),
                  ("Priority", f"{priority_icon('normal')} Normal"),
                  ("Opened", discord.utils.format_dt(discord.utils.utcnow(), "R"))]
        extra = []
        if settings["ticket_open_message"]:
            extra = [ui.Separator(), ui.TextDisplay(settings["ticket_open_message"][:1500])]
        ping = " ".join([user.mention] + ([r.mention for r in roles] if settings["ticket_ping_staff"] else []))
        view = card(f"{emoji} Ticket #{number:04d}: {subject}", details or "*No details provided.*",
                    top=ping, color=color(settings), thumbnail=user.display_avatar.url, fields=fields, extra=extra,
                    footer="Staff will be with you shortly · Press Close when your issue is resolved",
                    rows=[row(ClaimButton(), CloseButton())])
        msg = await channel.send(view=view, allowed_mentions=discord.AllowedMentions(users=True, roles=True))
        try:
            await msg.pin(reason="Ticket controls")
        except discord.HTTPException:
            pass

        await db.log_ticket_message(ticket_id, user.id, str(user), user.display_avatar.url,
                                    f"**{subject}**\n{details}".strip(), False)
        return channel, None

    async def _open_web(self, user: discord.Member, category: dict | None, subject: str, details: str,
                        settings: dict) -> tuple[str | None, str | None]:
        """Website ticket: no channel. The conversation happens on the dashboard and the member's support page."""
        guild = user.guild
        number = await db.next_ticket_number(guild.id)
        ticket_id = await db.create_ticket(number, guild.id, None, user.id,
                                           category["id"] if category else None, subject, "normal")
        await db.log_ticket_message(ticket_id, user.id, str(user), user.display_avatar.url,
                                    f"**{subject}**\n{details}".strip(), False)
        ticket = await db.get_ticket(ticket_id)
        # Tell staff in the ticket log channel, since there's no channel to ping them in
        log_channel = guild.get_channel(settings["ticket_log_chan"] or 0)
        if log_channel:
            roles = [r for r in (guild.get_role(i) for i in await self.staff_role_ids(ticket)) if r]
            ping = " ".join(r.mention for r in roles) if settings["ticket_ping_staff"] and roles else None
            emoji = category["emoji"] if category else icons.t("ticket")
            try:
                await log_channel.send(view=card(
                    f"{emoji} New ticket #{number:04d}: {subject}", (details or "*No details provided.*")[:1500],
                    top=ping, color=color(settings), thumbnail=user.display_avatar.url,
                    fields=[("Opened by", f"{user.mention} · `{user.id}`"),
                            ("Type", category["name"] if category else "General")],
                    rows=[row(link("Open in dashboard", self.dashboard_url(ticket), icons.e("link")))]),
                    allowed_mentions=discord.AllowedMentions(roles=True))
            except discord.HTTPException:
                log.warning("Could not announce web ticket %s", ticket_id)
        return ticket_url(ticket), None

    @staticmethod
    def dashboard_url(ticket: dict) -> str:
        return f"{config.SITE_URL}/servers/{ticket['guild_id']}#ticket/{ticket['id']}"

    async def member_reply(self, ticket: dict, user: discord.abc.User, content: str):
        """The ticket owner replied on the website."""
        avatar = user.display_avatar.url
        await db.log_ticket_message(ticket["id"], user.id, str(user), avatar, content, False)
        channel = self.bot.get_channel(ticket["channel_id"] or 0)
        if channel:  # Discord-mode ticket answered from the website: mirror it into the channel
            await channel.send(view=card(f"{user.display_name}", content[:3800], thumbnail=avatar,
                                         footer="Sent from the website"), allowed_mentions=NO_PINGS)
        if ticket["status"] == "open":
            return  # staff already have unread messages; don't notify for every one
        await db.update_ticket(ticket["id"], status="open")
        if channel or not ticket["assigned_to"]:
            return
        try:  # Website ticket with a claimer: let them know the member answered
            staff = self.bot.get_user(ticket["assigned_to"]) or await self.bot.fetch_user(ticket["assigned_to"])
            guild = self.bot.get_guild(ticket["guild_id"])
            await staff.send(view=card(
                f"New reply on ticket #{ticket['ticket_number']:04d}",
                f"**{user}** replied in **{guild.name if guild else 'a server'}**.\n>>> {content[:500]}",
                rows=[row(link("Open in dashboard", self.dashboard_url(ticket), icons.e("link")))]))
        except discord.HTTPException:
            pass

    async def post_panel(self, channel: discord.TextChannel, title: str | None = None,
                         description: str | None = None):
        settings = await db.get_guild(channel.guild.id)
        cats = await db.get_categories(channel.guild.id)
        types = "\n".join(f"{c['emoji']} **{c['name']}**" + (f"\n-# {c['description']}" if c["description"] else "")
                          for c in cats)
        view = card(title or settings["panel_title"] or "Need help?",
                    description or settings["panel_description"]
                    or "Pick a ticket type below and we'll be right with you.",
                    color=color(settings), thumbnail=channel.guild.icon.url if channel.guild.icon else None,
                    extra=[ui.Separator(), ui.TextDisplay(types[:3500])] if types else (),
                    rows=[row(PanelSelect(panel_options(cats)))]
                    + ([row(link("My tickets", f"{config.SITE_URL}/support/{channel.guild.id}", icons.e("link")))]
                       if web_mode(settings) else []),
                    footer="Tickets are handled on our website" if web_mode(settings) else None)
        await channel.send(view=view)

    async def assign(self, ticket: dict, staff: discord.abc.User):
        await db.update_ticket(ticket["id"], assigned_to=staff.id)
        channel = self.bot.get_channel(ticket["channel_id"] or 0)
        if channel and channel.topic and "Claimed by" not in channel.topic:
            try:
                await channel.edit(topic=f"{channel.topic} | Claimed by {staff}"[:1024])
            except discord.HTTPException:
                pass

    async def set_priority(self, ticket: dict, priority: str, by: discord.abc.User):
        await db.update_ticket(ticket["id"], priority=priority)
        channel = self.bot.get_channel(ticket["channel_id"] or 0)
        if channel:
            await channel.send(view=notice(f"{priority_icon(priority)} Priority set to **{priority}** by {by.mention}", icon=None),
                               allowed_mentions=NO_PINGS)

    async def staff_reply(self, ticket: dict, staff_id: int, staff_name: str, avatar: str | None, content: str):
        """Post a message into the ticket on behalf of a staff member using the dashboard."""
        settings = await db.get_guild(ticket["guild_id"])
        if ticket["channel_id"]:
            channel = self.bot.get_channel(ticket["channel_id"] or 0)
            if not channel:
                raise RuntimeError("Ticket channel no longer exists")
            await channel.send(view=card(f"{staff_name} · staff", content[:3800], top=f"<@{ticket['creator_id']}>",
                                         color=color(settings), thumbnail=avatar, footer="Sent from the web dashboard"),
                               allowed_mentions=discord.AllowedMentions(users=True))
        await db.log_ticket_message(ticket["id"], staff_id, staff_name, avatar, content, True)
        await db.update_ticket(ticket["id"], status="pending")
        if not ticket["channel_id"]:
            await self.notify_member(ticket, "Staff have responded to your ticket.")

    async def notify_member(self, ticket: dict, text: str):
        """DM the ticket owner about a website ticket (there's no channel to ping them in)."""
        try:
            user = self.bot.get_user(ticket["creator_id"]) or await self.bot.fetch_user(ticket["creator_id"])
            guild = self.bot.get_guild(ticket["guild_id"])
            await user.send(view=card(
                f"Ticket #{ticket['ticket_number']:04d}" + (f" in {guild.name}" if guild else ""), text,
                color=color(await db.get_guild(ticket["guild_id"])),
                rows=[row(link("View and reply", ticket_url(ticket), icons.e("link")))]))
        except discord.HTTPException:
            pass

    def summary_card(self, ticket: dict, closer: discord.abc.User, reason: str | None, count: int,
                     file: discord.File | None = None, intro: str | None = None) -> ui.LayoutView:
        fields = [("Opened by", f"<@{ticket['creator_id']}>"), ("Closed by", closer.mention),
                  ("Claimed by", f"<@{ticket['assigned_to']}>" if ticket["assigned_to"] else "Nobody"),
                  ("Subject", ticket["subject"] or "None"), ("Reason", reason or "No reason given"),
                  ("Messages", count)]
        url = self.dashboard_url(ticket)
        return card(f"Ticket #{ticket['ticket_number']:04d} closed", intro, color=discord.Color.red(),
                    fields=fields, extra=[attachment(file)] if file else (),
                    rows=[] if intro else [row(link("View on dashboard", url, icons.e("link")))])

    async def close_ticket(self, ticket: dict, closer: discord.abc.User, reason: str | None):
        await db.update_ticket(ticket["id"], status="closed", closed_by=closer.id, close_reason=reason)
        if ticket["channel_id"]:
            self.channels.pop(ticket["channel_id"], None)
        ticket = await db.get_ticket(ticket["id"])
        guild = self.bot.get_guild(ticket["guild_id"])
        messages = await db.get_ticket_messages(ticket["id"])
        guild_name = guild.name if guild else "Unknown server"
        settings = await db.get_guild(ticket["guild_id"])

        if guild:
            log_channel = guild.get_channel(settings["ticket_log_chan"] or 0)
            if log_channel:
                file = transcript.as_file(ticket, messages, guild_name)
                try:
                    await log_channel.send(view=self.summary_card(ticket, closer, reason, len(messages), file),
                                           file=file, allowed_mentions=NO_PINGS)
                except discord.HTTPException:
                    log.warning("Could not post transcript for ticket %s", ticket["id"])

        try:
            creator = self.bot.get_user(ticket["creator_id"]) or await self.bot.fetch_user(ticket["creator_id"])
            file = transcript.as_file(ticket, messages, guild_name) if settings["ticket_dm_transcript"] else None
            view = closed_dm(ticket, guild, settings, file.filename if file else None)
            await creator.send(view=view, **({"file": file} if file else {}))
        except discord.HTTPException:
            pass

        channel = self.bot.get_channel(ticket["channel_id"] or 0)
        if channel:
            await channel.send(view=notice("Ticket closed. This channel will be deleted in 5 seconds.", "bad", icon="lock"))
            await asyncio.sleep(5)
            try:
                await channel.delete(reason=f"Ticket closed by {closer}")
            except discord.HTTPException:
                pass

    # ─── Listeners ──────────────────────────────────────────────────────────
    @commands.Cog.listener()
    async def on_message(self, message: discord.Message):
        if message.author.bot or message.channel.id not in self.channels:
            return
        ticket_id = self.channels[message.channel.id]
        ticket = await db.get_ticket(ticket_id)
        if not ticket:
            return
        staff = isinstance(message.author, discord.Member) and await self.is_staff(message.author, ticket)
        content = message.content
        if message.attachments:
            content += "\n" + "\n".join(a.url for a in message.attachments)
        if not content.strip():
            return
        await db.log_ticket_message(ticket_id, message.author.id, str(message.author),
                                    message.author.display_avatar.url, content, staff)
        new_status = "pending" if staff else "open"
        if ticket["status"] != new_status:
            await db.update_ticket(ticket_id, status=new_status)

    @commands.Cog.listener()
    async def on_guild_channel_delete(self, channel: discord.abc.GuildChannel):
        ticket_id = self.channels.pop(channel.id, None)
        if ticket_id:
            await db.update_ticket(ticket_id, status="closed", close_reason="Channel deleted")

    # ─── /ticket ────────────────────────────────────────────────────────────
    async def _ticket_here(self, interaction: discord.Interaction, staff_only: bool = False) -> dict | None:
        ticket = await db.get_ticket_by_channel(interaction.channel_id)
        if not ticket or ticket["status"] == "closed":
            await interaction.response.send_message(view=notice("This isn't an open ticket channel.", "bad"),
                                                    ephemeral=True)
            return None
        if staff_only and not await self.is_staff(interaction.user, ticket):
            await interaction.response.send_message(view=notice("Only staff can do that.", "bad"), ephemeral=True)
            return None
        return ticket

    async def _type_autocomplete(self, interaction: discord.Interaction, current: str):
        cats = await db.get_categories(interaction.guild_id)
        return [app_commands.Choice(name=f"{c['emoji']} {c['name']}", value=str(c["id"]))
                for c in cats if current.lower() in c["name"].lower()][:25]

    @ticket.command(name="new", description="Open a new support ticket")
    @app_commands.describe(type="What the ticket is about")
    async def new(self, interaction: discord.Interaction, type: str | None = None):
        await start_open_flow(interaction, int(type) if type and type.isdigit() else None)

    new.autocomplete("type")(_type_autocomplete)

    @ticket.command(name="close", description="Close this ticket")
    async def close(self, interaction: discord.Interaction, reason: str | None = None):
        ticket = await self._ticket_here(interaction)
        if not ticket:
            return
        if interaction.user.id != ticket["creator_id"] and not await self.is_staff(interaction.user, ticket):
            return await interaction.response.send_message(view=notice("You can't close this ticket.", "bad"),
                                                           ephemeral=True)
        await interaction.response.send_message(view=notice(f"Closing ticket… ({interaction.user.mention})", icon="lock"),
                                                allowed_mentions=NO_PINGS)
        await self.close_ticket(ticket, interaction.user, reason)

    @ticket.command(name="claim", description="Claim this ticket")
    async def claim(self, interaction: discord.Interaction):
        ticket = await self._ticket_here(interaction, staff_only=True)
        if ticket:
            await self.assign(ticket, interaction.user)
            await interaction.response.send_message(
                view=notice(f"{interaction.user.mention} claimed this ticket.", "ok", icon="claim"), allowed_mentions=NO_PINGS)

    @ticket.command(name="unclaim", description="Release your claim on this ticket")
    async def unclaim(self, interaction: discord.Interaction):
        ticket = await self._ticket_here(interaction, staff_only=True)
        if ticket:
            await db.update_ticket(ticket["id"], assigned_to=None)
            await interaction.response.send_message(view=notice("This ticket is no longer claimed."))

    @ticket.command(name="add", description="Add a member to this ticket")
    async def add(self, interaction: discord.Interaction, member: discord.Member):
        ticket = await self._ticket_here(interaction, staff_only=True)
        if ticket:
            await interaction.channel.set_permissions(member, view_channel=True, send_messages=True,
                                                      attach_files=True, read_message_history=True)
            await interaction.response.send_message(view=notice(f"Added {member.mention} to the ticket.", "ok", icon="plus"))

    @ticket.command(name="remove", description="Remove a member from this ticket")
    async def remove(self, interaction: discord.Interaction, member: discord.Member):
        ticket = await self._ticket_here(interaction, staff_only=True)
        if ticket:
            if member.id == ticket["creator_id"]:
                return await interaction.response.send_message(
                    view=notice("You can't remove the ticket owner.", "bad"), ephemeral=True)
            await interaction.channel.set_permissions(member, overwrite=None)
            await interaction.response.send_message(view=notice(f"Removed {member.mention} from the ticket.", icon="minus"),
                                                    allowed_mentions=NO_PINGS)

    @ticket.command(name="rename", description="Rename this ticket channel")
    async def rename(self, interaction: discord.Interaction, name: str):
        ticket = await self._ticket_here(interaction, staff_only=True)
        if ticket:
            await interaction.channel.edit(name=name[:90])
            await interaction.response.send_message(view=notice(f"Renamed to **{interaction.channel.name}**.", "ok"),
                                                    ephemeral=True)

    @ticket.command(name="priority", description="Set this ticket's priority")
    @app_commands.choices(level=PRIORITY_CHOICES)
    async def priority(self, interaction: discord.Interaction, level: app_commands.Choice[str]):
        ticket = await self._ticket_here(interaction, staff_only=True)
        if ticket:
            await interaction.response.defer(ephemeral=True)
            await self.set_priority(ticket, level.value, interaction.user)
            await interaction.followup.send(view=notice("Priority updated.", "ok"), ephemeral=True)

    @ticket.command(name="note", description="Add a private staff note (visible only on the dashboard)")
    async def note(self, interaction: discord.Interaction, text: str):
        ticket = await self._ticket_here(interaction, staff_only=True)
        if ticket:
            await db.add_note(ticket["id"], interaction.user.id, str(interaction.user), text)
            await interaction.response.send_message(view=notice("Note saved to the dashboard.", "ok", icon="note"),
                                                    ephemeral=True)

    # ─── /ticketadmin ───────────────────────────────────────────────────────
    @admin.command(name="panel", description="Post the ticket panel in a channel")
    async def panel(self, interaction: discord.Interaction, channel: discord.TextChannel,
                    title: str | None = None, description: str | None = None):
        await self.post_panel(channel, title, description)
        await interaction.response.send_message(view=notice(f"Panel posted in {channel.mention}.", "ok"),
                                                ephemeral=True)

    @admin.command(name="addtype", description="Add a ticket type (shown in the panel dropdown)")
    @app_commands.describe(support_role="Extra role that can see tickets of this type")
    async def addtype(self, interaction: discord.Interaction, name: app_commands.Range[str, 1, 50],
                      emoji: str = "🎫", description: app_commands.Range[str, 0, 100] | None = None,
                      support_role: discord.Role | None = None):
        if len(await db.get_categories(interaction.guild_id)) >= 25:
            return await interaction.response.send_message(
                view=notice("You can have at most 25 ticket types.", "bad"), ephemeral=True)
        await db.ensure_guild(interaction.guild_id, interaction.guild.name)
        await db.add_category(interaction.guild_id, name, emoji, description,
                              support_role.id if support_role else None)
        await interaction.response.send_message(view=notice(
            f"Added ticket type {emoji} **{name}**. Re-post the panel with `/ticketadmin panel` to show it.", "ok"),
            ephemeral=True)

    @admin.command(name="removetype", description="Remove a ticket type")
    async def removetype(self, interaction: discord.Interaction, type: str):
        if not type.isdigit():
            return await interaction.response.send_message(view=notice("Pick a type from the list.", "bad"),
                                                           ephemeral=True)
        await db.delete_category(interaction.guild_id, int(type))
        await interaction.response.send_message(
            view=notice("Ticket type removed. Re-post the panel to update it.", "ok"), ephemeral=True)

    removetype.autocomplete("type")(_type_autocomplete)

    @admin.command(name="stats", description="Ticket statistics for this server")
    async def stats(self, interaction: discord.Interaction):
        s = await db.ticket_stats(interaction.guild_id)
        top = await db.fetchall(
            "SELECT closed_by, COUNT(*) AS c FROM tickets WHERE guild_id = %s AND status = 'closed' "
            "AND closed_by IS NOT NULL GROUP BY closed_by ORDER BY c DESC LIMIT 5", interaction.guild_id)
        rating = await db.fetchone(
            "SELECT AVG(rating) AS r, COUNT(rating) AS n FROM tickets WHERE guild_id = %s", interaction.guild_id)
        numbers = (f"**{int(s['open_count'])}** open · **{int(s['pending_count'])}** awaiting user · "
                   f"**{int(s['closed_count'])}** closed · **{int(s['closed_week'])}** closed this week")
        fields = [("Avg resolution", f"{float(s['avg_minutes'] or 0) / 60:.1f}h"),
                  ("Avg rating", f"{icons.t('star')} {float(rating['r']):.2f} out of 5 ({rating['n']} ratings)" if rating["n"] else "No ratings yet"),
                  ("Top closers", "\n".join(f"<@{r['closed_by']}>: {r['c']} closed" for r in top) or "Nobody yet")]
        await interaction.response.send_message(view=card(
            f"{icons.t('chart')} Ticket statistics", numbers, color=config.EMBED_COLOR, fields=fields,
            rows=[row(link("Open inbox", f"{config.SITE_URL}/servers/{interaction.guild_id}#inbox", icons.e("link")))]),
            ephemeral=True, allowed_mentions=NO_PINGS)


async def setup(bot: commands.Bot):
    await bot.add_cog(Tickets(bot))
