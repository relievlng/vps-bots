"""
/code: staff make discount and gift codes for the Void website (voidbp.com) from Discord.

The website does the work and decides who may: the person's Discord ID is sent along, and the
website only accepts the team (its Owner/Management roles, or a website admin). Codes show up in
the website's admin panel too (Admin -> Discount codes / Gift codes).

    /code discount   money off at card checkout (percent or amount, any plan or one plan)
    /code gift       a plan for free, redeemed on the website's dashboard; can DM it to someone
    /code disable    turn a code off
    /code list       the newest codes

Loaded from void_bot.py:
    import site_codes
    site_codes.setup(bot, tree, guild=_guild_obj(), config=CONFIG)

Added 2026-12-11.
"""

import logging
import time
from typing import Optional

import aiohttp
import discord
from discord import app_commands

log = logging.getLogger("site_codes")

PURPLE = 0x8B5CF6
RED = 0xEF4444

_state: dict = {"config": {}}
_plans_cache: dict = {"at": 0.0, "plans": []}

TERM_CHOICES = [
    app_commands.Choice(name="1 Month", value="month"),
    app_commands.Choice(name="3 Months", value="quarter"),
    app_commands.Choice(name="Lifetime", value="lifetime"),
]


# ------------------------------------------------------------------ talking to the website

async def _api(method: str, path: str, payload: Optional[dict] = None, params: Optional[dict] = None) -> dict:
    cfg = _state["config"]
    key = cfg.get("site_api_key")
    url = (cfg.get("site_url") or "").rstrip("/")
    if not key or not url:
        return {"ok": False, "error": "The bot isn't linked to the website (VOIDBP_API_KEY isn't set)."}
    headers = {"Authorization": f"Bearer {key}", "User-Agent": "VoidBot (codes)"}
    try:
        async with aiohttp.ClientSession(headers=headers) as sess:
            async with sess.request(method, f"{url}{path}", json=payload, params=params,
                                    timeout=aiohttp.ClientTimeout(total=12)) as resp:
                data = await resp.json(content_type=None)
                if not isinstance(data, dict):
                    data = {}
                if resp.status == 403 and data.get("error") in ("forbidden", "private"):
                    return {"ok": False, "error": "The website refused the bot's key. Check VOIDBP_API_KEY."}
                if resp.status != 200 and "error" not in data:
                    data["error"] = f"The website answered with an error ({resp.status})."
                data.setdefault("ok", resp.status == 200 and "error" not in data)
                return data
    except Exception as ex:  # network, timeout, bad JSON
        log.warning("Website %s %s failed: %s", method, path, ex)
        return {"ok": False, "error": "Couldn't reach the website. Try again in a minute."}


async def _plans() -> list:
    """The website's plans, cached for a minute (for the plan picker)."""
    if time.monotonic() - _plans_cache["at"] < 60 and _plans_cache["plans"]:
        return _plans_cache["plans"]
    data = await _api("GET", "/api/bot/plans")
    plans = data.get("plans") if data.get("ok") else None
    if isinstance(plans, list):
        _plans_cache.update(at=time.monotonic(), plans=plans)
    return _plans_cache["plans"]


async def _plan_autocomplete(interaction: discord.Interaction, current: str) -> list:
    text = (current or "").lower()
    out = []
    for p in await _plans():
        name = str(p.get("name", "Plan"))
        if text and text not in name.lower():
            continue
        label = name if p.get("active") else f"{name} (hidden on the site)"
        out.append(app_commands.Choice(name=label[:100], value=str(p.get("id"))))
    return out[:25]


async def _plan_id(value: Optional[str]) -> Optional[int]:
    """The plan picker gives an ID; someone typing a name by hand gets it looked up."""
    if not value:
        return None
    if value.isdigit():
        return int(value)
    for p in await _plans():
        if str(p.get("name", "")).lower() == value.lower():
            return int(p["id"])
    return -1


def _who(interaction: discord.Interaction) -> dict:
    return {"by_discord_id": str(interaction.user.id), "by_name": interaction.user.name}


# ------------------------------------------------------------------ replies

def _error(text: str) -> discord.Embed:
    return discord.Embed(description=f"**Couldn't do that.** {text}", color=RED)


def _uses_text(max_uses: int, gift: bool) -> str:
    if not max_uses:
        return "No limit"
    if gift:
        return "1 person" if max_uses == 1 else f"{max_uses} people"
    return "Once" if max_uses == 1 else f"{max_uses} times"


def _code_embed(data: dict, title: str) -> discord.Embed:
    gift = data.get("kind") == "gift"
    e = discord.Embed(title=title, color=PURPLE)
    e.add_field(name="Code", value=f"```{data.get('code')}```", inline=False)
    e.add_field(name="Gives" if gift else "Takes off", value=str(data.get("summary", "")), inline=False)
    e.add_field(name="Can be redeemed by" if gift else "Can be used", value=_uses_text(int(data.get("max_uses") or 0), gift))
    e.add_field(name="Last day", value=str(data.get("expires_on") or "No end"))
    if gift:
        e.add_field(name="Redeem link", value=str(data.get("redeem_url", "")), inline=False)
        e.set_footer(text="They sign in on the website and the plan lands in their orders. Then they open a ticket on it for their key.")
    else:
        e.set_footer(text="Buyers type it on the pricing page before Pay with card.")
    return e


# ------------------------------------------------------------------ /code

code_group = app_commands.Group(name="code", description="Make discount and gift codes for the website")


@code_group.command(name="discount", description="Make a discount code for the website's card checkout")
@app_commands.describe(
    percent="Percent off, 1 to 99 (fill in this or amount)",
    amount="Amount off in the plan's currency, e.g. 5 or 2.50 (fill in this or percent)",
    plan="Only this plan (leave empty for every plan)",
    length="Only this length (leave empty for any)",
    uses="How many times it can be used in total (leave empty for no limit)",
    days="How many days it works for (leave empty to keep it going)",
    code="Pick the code yourself, e.g. SUMMER20 (leave empty to make one up)",
    once_per_person="Each person can use it once (on unless you turn it off)",
)
@app_commands.choices(length=TERM_CHOICES)
@app_commands.autocomplete(plan=_plan_autocomplete)
async def code_discount(
    interaction: discord.Interaction,
    percent: Optional[app_commands.Range[int, 1, 99]] = None,
    amount: Optional[app_commands.Range[float, 0.01, 100000.0]] = None,
    plan: Optional[str] = None,
    length: Optional[app_commands.Choice[str]] = None,
    uses: Optional[app_commands.Range[int, 1, 100000]] = None,
    days: Optional[app_commands.Range[int, 1, 3650]] = None,
    code: Optional[app_commands.Range[str, 3, 32]] = None,
    once_per_person: Optional[bool] = None,
):
    await interaction.response.defer(ephemeral=True, thinking=True)
    if (percent is None) == (amount is None):
        await interaction.followup.send(embed=_error("Fill in a percent off or an amount off (one of them)."), ephemeral=True)
        return
    plan_id = await _plan_id(plan)
    if plan_id == -1:
        await interaction.followup.send(embed=_error("Pick the plan from the list."), ephemeral=True)
        return
    data = await _api("POST", "/api/bot/codes", {
        "kind": "discount",
        **_who(interaction),
        "code": code or "",
        "percent_off": percent,
        "amount_off_cents": round(amount * 100) if amount is not None else None,
        "plan_id": plan_id or 0,
        "term": length.value if length else "",
        "max_uses": uses or 0,
        "days": days or 0,
        "once_per_user": once_per_person is not False,
    })
    if not data.get("ok"):
        await interaction.followup.send(embed=_error(str(data.get("error", "Something went wrong."))), ephemeral=True)
        return
    log.info("%s made discount code %s (%s)", interaction.user, data.get("code"), data.get("summary"))
    await interaction.followup.send(embed=_code_embed(data, "Discount code made"), ephemeral=True)


@code_group.command(name="gift", description="Make a gift code that gives a plan for free")
@app_commands.describe(
    plan="The plan it gives",
    length="How long it gives the plan for",
    uses="How many people can redeem it (leave empty for 1)",
    days="How many days it can be redeemed for (leave empty to keep it going)",
    code="Pick the code yourself (leave empty to make one up)",
    send_to="DM the code to this member",
    note="A note for staff, e.g. who it's for or which giveaway",
)
@app_commands.choices(length=TERM_CHOICES)
@app_commands.autocomplete(plan=_plan_autocomplete)
async def code_gift(
    interaction: discord.Interaction,
    plan: str,
    length: app_commands.Choice[str],
    uses: Optional[app_commands.Range[int, 1, 100000]] = None,
    days: Optional[app_commands.Range[int, 1, 3650]] = None,
    code: Optional[app_commands.Range[str, 3, 32]] = None,
    send_to: Optional[discord.Member] = None,
    note: Optional[app_commands.Range[str, 1, 200]] = None,
):
    await interaction.response.defer(ephemeral=True, thinking=True)
    plan_id = await _plan_id(plan)
    if not plan_id or plan_id == -1:
        await interaction.followup.send(embed=_error("Pick the plan from the list."), ephemeral=True)
        return
    if send_to and not note:
        note = f"For {send_to.name} ({send_to.id})"
    data = await _api("POST", "/api/bot/codes", {
        "kind": "gift",
        **_who(interaction),
        "code": code or "",
        "plan_id": plan_id,
        "term": length.value,
        "max_uses": uses or 1,
        "days": days or 0,
        "note": note or "",
    })
    if not data.get("ok"):
        await interaction.followup.send(embed=_error(str(data.get("error", "Something went wrong."))), ephemeral=True)
        return
    log.info("%s made gift code %s (%s)", interaction.user, data.get("code"), data.get("summary"))
    embed = _code_embed(data, "Gift code made")
    if send_to:
        dm = discord.Embed(
            title="You've been gifted a plan",
            description=f"**{data.get('summary')}** from the Void team.\n\n"
                        f"Your code:\n```{data.get('code')}```"
                        "Press the button, sign in, and press Redeem. Then open a ticket on the new order for your key.",
            color=PURPLE,
        )
        if data.get("expires_on"):
            dm.set_footer(text=f"Redeem it by {data.get('expires_on')}.")
        view = discord.ui.View()
        view.add_item(discord.ui.Button(label="Redeem on the website", url=str(data.get("redeem_url"))))
        try:
            await send_to.send(embed=dm, view=view)
            embed.description = f"Sent to {send_to.mention} in their DMs."
        except (discord.Forbidden, discord.HTTPException):
            embed.description = f"Couldn't DM {send_to.mention} (their DMs are closed). Send them the code yourself."
    await interaction.followup.send(embed=embed, ephemeral=True)


@code_group.command(name="disable", description="Turn a discount or gift code off")
@app_commands.describe(code="The code to turn off")
async def code_disable(interaction: discord.Interaction, code: app_commands.Range[str, 3, 40]):
    await interaction.response.defer(ephemeral=True, thinking=True)
    data = await _api("POST", "/api/bot/codes/disable", {**_who(interaction), "code": code})
    if not data.get("ok"):
        await interaction.followup.send(embed=_error(str(data.get("error", "Something went wrong."))), ephemeral=True)
        return
    log.info("%s turned off %s code %s", interaction.user, data.get("kind"), data.get("code"))
    kind = "Gift" if data.get("kind") == "gift" else "Discount"
    await interaction.followup.send(embed=discord.Embed(description=f"{kind} code `{data.get('code')}` is off now. It can be turned back on in the website's admin panel.", color=PURPLE), ephemeral=True)


@code_group.command(name="list", description="The newest discount and gift codes")
async def code_list(interaction: discord.Interaction):
    await interaction.response.defer(ephemeral=True, thinking=True)
    data = await _api("GET", "/api/bot/codes", params={"by_discord_id": str(interaction.user.id)})
    if not data.get("ok"):
        await interaction.followup.send(embed=_error(str(data.get("error", "Something went wrong."))), ephemeral=True)
        return

    def lines(rows: list, gift: bool) -> str:
        out = []
        for r in rows:
            used = f"{r.get('uses', 0)}/{r.get('max_uses')}" if r.get("max_uses") else f"{r.get('uses', 0)} used"
            state = "" if r.get("state") == "active" else f" · **{r.get('state')}**"
            out.append(f"`{r.get('code')}` {r.get('summary')} · {used}{state}")
        text = "\n".join(out) or "None yet."
        return text if len(text) <= 1024 else text[:1020] + "…"

    e = discord.Embed(title="Codes", color=PURPLE)
    e.add_field(name="Discount codes", value=lines(data.get("discounts") or [], False), inline=False)
    e.add_field(name="Gift codes", value=lines(data.get("gifts") or [], True), inline=False)
    e.set_footer(text="The newest 10 of each. All of them are in the website's admin panel.")
    await interaction.followup.send(embed=e, ephemeral=True)


def setup(bot: discord.Client, tree: app_commands.CommandTree, *, guild: Optional[discord.abc.Snowflake] = None,
          config: Optional[dict] = None) -> None:
    """Add /code to the bot's command tree (before the tree is synced)."""
    _state["config"] = config if config is not None else {}
    tree.add_command(code_group, guild=guild)
    log.info("/code ready (website %s)", _state["config"].get("site_url", "not set"))
