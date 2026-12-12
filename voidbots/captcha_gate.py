"""Picture captcha in front of the verify buttons (main, customer and staff bots). Added 2026-12-11.

Press Verify -> a private message with a picture of a 5-character code, an "Enter code" button and a
"New picture" button -> a form where they type the code (plus any extra boxes the bot asks for, like the
customer bot's Invoice ID) -> right code: the bot's own next step runs (give the role, check the Invoice ID,
send the staff request) and its result replaces the picture. Wrong code: a new picture in the same message.

Codes use only letters and digits that are hard to mix up (no 0/O, 1/I/L, 2/Z, 5/S, 8/B, 6/G), aren't case
sensitive and last 5 minutes. 5 wrong codes in 10 minutes means a 10-minute wait. Everything is kept in
memory: after a restart people just press Verify again.

Use:
    import captcha_gate
    await captcha_gate.start(interaction, on_pass, scope="void-verify", title="Verification", color=0x9B59B6,
                             fields=[captcha_gate.Field("invoice", "Invoice ID", min_length=5, max_length=32)])

on_pass(interaction, values) runs after a right code; values holds the extra boxes by key. The interaction is
already answered by then (the picture is gone and the message says the code was right), so on_pass returns a
ui_v2.Card to show in that message, or sends its own messages with interaction.followup and returns None.
"""

import asyncio
import colorsys
import io
import logging
import math
import os
import random
import time
from typing import Awaitable, Callable, Dict, List, Optional, Sequence, Tuple

import discord

import ui_v2

log = logging.getLogger("captcha_gate")

ALPHABET = "ACDEFHJKMNPRTUVWXY3479"   # nothing that looks like something else
LENGTH = 5
CODE_TTL = 300        # seconds a picture's code works
VIEW_TTL = 900        # seconds the buttons keep answering (an old picture just gets a new one)
MAX_FAILS = 5         # wrong codes allowed ...
FAIL_WINDOW = 600     # ... within this many seconds,
LOCKOUT = 600         # then they wait this long
FILENAME = "captcha.png"
SIZE = (320, 120)

_FONT_NAMES = ("arialbd.ttf", "verdanab.ttf", "segoeuib.ttf", "consolab.ttf", "DejaVuSans-Bold.ttf")
_FONT_DIRS = (os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts"), "/usr/share/fonts/truetype/dejavu")
_rng = random.SystemRandom()

_fails: Dict[Tuple[str, int], List[float]] = {}    # (scope, user id) -> times of their wrong codes
_locked: Dict[Tuple[str, int], float] = {}         # (scope, user id) -> waiting until (unix time)

OnPass = Callable[[discord.Interaction, Dict[str, str]], Awaitable[Optional["ui_v2.Card"]]]


class Field:
    """An extra box in the code form, for example the customer bot's Invoice ID."""

    def __init__(self, key: str, label: str, *, placeholder: Optional[str] = None, min_length: Optional[int] = None,
                 max_length: Optional[int] = None, required: bool = True) -> None:
        self.key, self.label, self.placeholder = key, label, placeholder
        self.min_length, self.max_length, self.required = min_length, max_length, required


# ─── the picture ──────────────────────────────────────────────────────────────

def new_code() -> str:
    return "".join(_rng.choice(ALPHABET) for _ in range(LENGTH))


def _font_files() -> List[str]:
    found = []
    for d in _FONT_DIRS:
        for name in _FONT_NAMES:
            p = os.path.join(d, name)
            if os.path.isfile(p):
                found.append(p)
    return found


_FONTS = _font_files()


def _font(size: int):
    from PIL import ImageFont
    if _FONTS:
        return ImageFont.truetype(_rng.choice(_FONTS), size)
    return ImageFont.load_default(size=size)


def _dark() -> tuple:
    r, g, b = colorsys.hsv_to_rgb(_rng.random(), _rng.uniform(0.55, 0.95), _rng.uniform(0.22, 0.42))
    return int(r * 255), int(g * 255), int(b * 255)


def _soft() -> tuple:
    r, g, b = colorsys.hsv_to_rgb(_rng.random(), _rng.uniform(0.15, 0.45), _rng.uniform(0.62, 0.82))
    return int(r * 255), int(g * 255), int(b * 255)


def render(code: str) -> bytes:
    """PNG of the code: tilted letters in mixed fonts and colours, speckles, lines through it, a gentle wave."""
    from PIL import Image, ImageDraw, ImageFilter
    w, h = SIZE
    paper = tuple(_rng.randint(232, 247) for _ in range(3))
    img = Image.new("RGB", (w, h), paper)
    d = ImageDraw.Draw(img)

    for _ in range(1500):                                   # speckles
        c = _rng.randint(150, 215)
        d.point((_rng.randrange(w), _rng.randrange(h)), fill=(c, c, c))
    for _ in range(5):                                      # faint background curves
        y0, amp, per, ph = _rng.uniform(10, h - 10), _rng.uniform(4, 16), _rng.uniform(35, 120), _rng.uniform(0, 6.3)
        d.line([(x, y0 + amp * math.sin(x / per * 6.283 + ph)) for x in range(0, w + 4, 4)], fill=_soft(), width=1)

    slot = (w - 36) / len(code)
    for i, ch in enumerate(code):                           # the code, one tilted letter at a time
        font = _font(_rng.randint(56, 68))
        layer = Image.new("RGBA", (110, 120), (0, 0, 0, 0))
        ld = ImageDraw.Draw(layer)
        x0, y0, x1, y1 = ld.textbbox((0, 0), ch, font=font)
        ld.text(((110 - (x1 - x0)) / 2 - x0, (120 - (y1 - y0)) / 2 - y0), ch, font=font, fill=_dark() + (255,))
        layer = layer.rotate(_rng.uniform(-26, 26), resample=Image.BICUBIC)
        cx = 18 + slot * (i + 0.5) + _rng.uniform(-4, 4)
        cy = h / 2 + _rng.uniform(-7, 7)
        img.paste(layer, (int(cx - 55), int(cy - 60)), layer)

    for _ in range(2):                                      # lines through the letters
        y0, amp, per, ph = _rng.uniform(35, h - 35), _rng.uniform(6, 18), _rng.uniform(60, 160), _rng.uniform(0, 6.3)
        d.line([(x, y0 + amp * math.sin(x / per * 6.283 + ph)) for x in range(0, w + 4, 4)],
               fill=_dark(), width=_rng.randint(2, 3))

    amp, per, ph = _rng.uniform(2.5, 4.5), _rng.uniform(45, 80), _rng.uniform(0, 6.3)
    waved = Image.new("RGB", (w, h), paper)                 # a gentle wave over everything
    for x in range(w):
        waved.paste(img.crop((x, 0, x + 1, h)), (x, int(round(amp * math.sin(x / per * 6.283 + ph)))))
    waved = waved.filter(ImageFilter.SMOOTH)

    buf = io.BytesIO()
    waved.save(buf, "PNG", optimize=True)
    return buf.getvalue()


# ─── wrong-code limits ────────────────────────────────────────────────────────

def _key(interaction: discord.Interaction, scope: str) -> Tuple[str, int]:
    return scope, interaction.user.id


def locked_until(key: Tuple[str, int]) -> float:
    until = _locked.get(key, 0)
    if until and until <= time.time():
        _locked.pop(key, None)
        _fails.pop(key, None)
        return 0
    return until


def _record_fail(key: Tuple[str, int]) -> int:
    """Count a wrong code. Returns how many tries are left (0 = they now have to wait)."""
    now = time.time()
    recent = [t for t in _fails.get(key, []) if now - t < FAIL_WINDOW] + [now]
    _fails[key] = recent
    if len(recent) >= MAX_FAILS:
        _locked[key] = now + LOCKOUT
        return 0
    return MAX_FAILS - len(recent)


# ─── the Discord side ─────────────────────────────────────────────────────────

class _EnterButton(discord.ui.Button):
    def __init__(self, gate: "_Gate") -> None:
        super().__init__(label="Enter code", style=discord.ButtonStyle.primary, emoji=ui_v2.partial_emoji("key"))
        self.gate = gate

    async def callback(self, interaction: discord.Interaction) -> None:
        await self.gate.open_form(interaction)


class _NewPictureButton(discord.ui.Button):
    def __init__(self, gate: "_Gate") -> None:
        super().__init__(label="New picture", style=discord.ButtonStyle.secondary,
                         emoji=ui_v2.partial_emoji("refresh"))
        self.gate = gate

    async def callback(self, interaction: discord.Interaction) -> None:
        await self.gate.show(interaction, edit=True)


class _CodeForm(discord.ui.Modal):
    def __init__(self, gate: "_Gate") -> None:
        super().__init__(title=gate.form_title[:45], timeout=VIEW_TTL)
        self.gate = gate
        self.code_box = discord.ui.TextInput(label="Code from the picture", placeholder="The 5 letters and numbers",
                                             min_length=LENGTH, max_length=LENGTH + 6)
        self.add_item(self.code_box)
        self.extra: Dict[str, discord.ui.TextInput] = {}
        for f in gate.fields:
            box = discord.ui.TextInput(label=f.label[:45], placeholder=f.placeholder, min_length=f.min_length,
                                       max_length=f.max_length, required=f.required)
            self.add_item(box)
            self.extra[f.key] = box

    async def on_submit(self, interaction: discord.Interaction) -> None:
        values = {k: str(box.value or "").strip() for k, box in self.extra.items()}
        await self.gate.check(interaction, str(self.code_box.value or ""), values)


class _Gate:
    """One captcha message: its current code, its buttons, and what runs after a right code."""

    def __init__(self, on_pass: OnPass, scope: str, title: str, note: Optional[str], color, fields: Sequence[Field],
                 form_title: Optional[str]) -> None:
        self.on_pass, self.scope, self.title, self.note, self.color = on_pass, scope, title, note, color
        self.fields = list(fields)
        self.form_title = form_title or title
        self.code: Optional[str] = None
        self.expires = 0.0

    # cards
    def _card(self, notice: Optional[str]) -> "ui_v2.Card":
        lines = []
        if notice:
            lines.append(f"**{notice}**\n")
        lines.append("Type the **5 letters and numbers** from the picture to show you're not a bot.")
        if self.note:
            lines.append(self.note)
        lines.append(f"-# Not case sensitive. This picture works until <t:{int(self.expires)}:t>. "
                     "Hard to read? Press **New picture**.")
        card = ui_v2.Card(self.title, "\n".join(lines), color=self.color, icon="shield")
        card.set_image(url=f"attachment://{FILENAME}")
        return card

    def _locked_card(self, until: float) -> "ui_v2.Card":
        return ui_v2.err_card("Too Many Wrong Codes",
                              f"Wait a bit, then press the button again. You can try again <t:{int(until)}:R>.")

    async def _answer(self, interaction: discord.Interaction, view, file: Optional[discord.File], edit: bool) -> None:
        """Show view (+ picture) as this interaction's answer: edit the captcha message when we can."""
        extra = {"file": file} if file else {}
        if edit and interaction.message is not None and not interaction.response.is_done():
            await interaction.response.edit_message(view=view, attachments=[file] if file else [])
        elif not interaction.response.is_done():
            await interaction.response.send_message(view=view, ephemeral=True, allowed_mentions=ui_v2.NO_PINGS,
                                                    **extra)
        else:
            await interaction.followup.send(view=view, ephemeral=True, allowed_mentions=ui_v2.NO_PINGS, **extra)

    # steps
    async def show(self, interaction: discord.Interaction, notice: Optional[str] = None, edit: bool = False) -> None:
        """Make a new code and show its picture (new private message, or the captcha message edited)."""
        until = locked_until(_key(interaction, self.scope))
        if until:
            await self._answer(interaction, ui_v2.layout(self._locked_card(until)), None, edit)
            return
        self.code = new_code()
        self.expires = time.time() + CODE_TTL
        png = await asyncio.get_running_loop().run_in_executor(None, render, self.code)
        view = ui_v2.layout(self._card(notice), [_EnterButton(self), _NewPictureButton(self)], timeout=VIEW_TTL)
        await self._answer(interaction, view, discord.File(io.BytesIO(png), filename=FILENAME), edit)

    async def open_form(self, interaction: discord.Interaction) -> None:
        until = locked_until(_key(interaction, self.scope))
        if until:
            await self._answer(interaction, ui_v2.layout(self._locked_card(until)), None, True)
            return
        if not self.code or time.time() > self.expires:
            await self.show(interaction, "That picture ran out of time. Here's a new one.", edit=True)
            return
        await interaction.response.send_modal(_CodeForm(self))

    async def check(self, interaction: discord.Interaction, typed: str, values: Dict[str, str]) -> None:
        key = _key(interaction, self.scope)
        until = locked_until(key)
        if until:
            await self._answer(interaction, ui_v2.layout(self._locked_card(until)), None, True)
            return
        if not self.code or time.time() > self.expires:
            await self.show(interaction, "That picture ran out of time. Here's a new one.", edit=True)
            return
        guess = "".join(ch for ch in typed.upper() if not ch.isspace() and ch != "-")
        if guess != self.code:
            self.code = None
            left = _record_fail(key)
            log.info("captcha %s: wrong code from %s (%s left)", self.scope, interaction.user.id, left)
            if not left:
                await self._answer(interaction, ui_v2.layout(self._locked_card(_locked[key])), None, True)
                return
            await self.show(interaction, f"That code wasn't right. Here's a new picture ({left} "
                                         f"{'try' if left == 1 else 'tries'} left).", edit=True)
            return

        # Right code: the picture goes, then the bot's own step
        self.code = None
        _fails.pop(key, None)
        log.info("captcha %s: passed by %s", self.scope, interaction.user.id)
        checking = ui_v2.Card(self.title, "Code correct. One moment...", color=ui_v2.OK_COLOR, icon="ok")
        try:
            if interaction.message is not None:
                await interaction.response.edit_message(view=ui_v2.layout(checking), attachments=[])
            else:
                await interaction.response.send_message(view=ui_v2.layout(checking), ephemeral=True)
        except discord.HTTPException as ex:
            log.warning("captcha %s: could not update the message: %s", self.scope, ex)
        try:
            result = await self.on_pass(interaction, values)
        except Exception:
            log.exception("captcha %s: the next step failed for %s", self.scope, interaction.user.id)
            result = ui_v2.err_card("Something Went Wrong", "The check passed but the next step failed. "
                                                            "Press the button again, or contact staff.")
        if result is None:
            result = ui_v2.ok_card(self.title, "Code correct.")
        try:
            await interaction.edit_original_response(view=ui_v2.layout(result), attachments=[])
        except discord.HTTPException:
            await interaction.followup.send(view=ui_v2.layout(result), ephemeral=True,
                                            allowed_mentions=ui_v2.NO_PINGS)


async def start(interaction: discord.Interaction, on_pass: OnPass, *, scope: str = "verify",
                title: str = "Verification", note: Optional[str] = None, color=None,
                fields: Sequence[Field] = (), form_title: Optional[str] = None) -> None:
    """Answer a Verify press with a private captcha message. on_pass runs once they type the right code."""
    await _Gate(on_pass, scope, title, note, color, fields, form_title).show(interaction)
