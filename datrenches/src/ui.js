// Purple theme (red for the faction bot) + a small helper for building Components V2 messages.
// Every message the bots send ends with the brand line (logo, name, invite link, website), set with /setup branding.
// card.banner() puts the Da Trenches banner (assets/banner.webp, or the red assets/banner-red.png on the faction bot)
// across the top of a card.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, escapeMarkdown, FileBuilder, MediaGalleryBuilder,
  MediaGalleryItemBuilder, MessageFlags, SectionBuilder, SeparatorBuilder, SeparatorSpacingSize,
  TextDisplayBuilder, ThumbnailBuilder,
} from 'discord.js';
import { config } from './config.js';
import { db } from './store.js';
import { activeSet, e, eObj } from './emojis.js';

// ── Branding ──────────────────────────────────────────────────
export const brandName = () => db.branding?.name || config.brand;

// The banner is uploaded together with the message (attachment://banner.webp). When a message that already
// has it is edited, Discord keeps the image, so messages that update often only upload it once (see bannerHash).
export const BANNER_NAME = 'banner.webp';
const BANNER_FILE = path.resolve('assets', BANNER_NAME);
export const RED_BANNER_NAME = 'banner-red.png'; // the faction bot's banner
const RED_BANNER_FILE = path.resolve('assets', RED_BANNER_NAME);
let bannerCache = { mtime: -1, hash: null };

/** A fingerprint of assets/banner.webp (null if there is none), to tell whether a message already has the current banner */
export function bannerHash() {
  try {
    const { mtimeMs } = fs.statSync(BANNER_FILE);
    if (mtimeMs !== bannerCache.mtime) bannerCache = { mtime: mtimeMs, hash: crypto.createHash('sha1').update(fs.readFileSync(BANNER_FILE)).digest('hex').slice(0, 16) };
  } catch {
    bannerCache = { mtime: -1, hash: null };
  }
  return bannerCache.hash;
}

/** Is the banner in a card an uploaded file (true) or SERVER_BANNER_URL (false)? */
export const bannerIsFile = () => !/^https?:\/\//.test(config.fivem.bannerUrl) && !!bannerHash();

/** The server's invite link for the brand line: your own (/setup branding invite), your vanity URL, or the one the bot made */
export function brandInvite() {
  const b = db.branding ?? {};
  if (b.invite === 'off') return null;
  const code = b.invite || b.vanity || b.autoInvite;
  return code ? `https://discord.gg/${code}` : null;
}

/** Your logo as an emoji, or the purple heart until there is one (a server without an icon) */
export function brandMark() {
  const logo = e('logo');
  return logo.startsWith('<') ? logo : e('heart');
}

/**
 * "<logo> **Da Trenches** • tagline • https://discord.gg/abc • https://website" — null when the brand line is off.
 * The links are written out in full: Discord refuses masked links whose text looks like a web address
 * ([discord.gg/abc](…) shows up as raw markdown), and a full link stays clickable and readable in screenshots.
 */
export function brandLine({ links = true } = {}) {
  const b = db.branding ?? {};
  if (b.footer === false) return null;
  const parts = [`${brandMark()} **${escapeMarkdown(brandName())}**`];
  if (b.tagline) parts.push(escapeMarkdown(b.tagline));
  if (links) {
    const invite = brandInvite();
    if (invite) parts.push(invite);
    if (b.website) parts.push(b.website);
  }
  return parts.join(' • ');
}

export const Colors = {
  primary: 0x8b5cf6, // violet
  royal: 0x7c3aed,
  deep: 0x6d28d9,
  grape: 0x581c87,
  light: 0xa78bfa,
  lavender: 0xc4b5fd,
  orchid: 0xc084fc,
  magenta: 0xd946ef,
  fuchsia: 0xa21caf,
};

/** The faction bot's colours */
export const Red = {
  primary: 0xef4444, // red
  crimson: 0xdc2626,
  deep: 0xb91c1c,
  blood: 0x991b1b,
  dark: 0x7f1d1d,
  light: 0xf87171,
  pink: 0xfca5a5,
  rose: 0xfb7185,
  scarlet: 0xf43f5e,
};

const THEMES = {
  purple: { primary: Colors.primary, ok: Colors.light, error: Colors.magenta, warn: Colors.orchid, info: Colors.primary },
  red: { primary: Red.primary, ok: Red.light, error: Red.blood, warn: Red.rose, info: Red.primary },
};
/** The colours of the bot whose message is being built: red on the faction bot, purple on the others */
export const theme = () => (activeSet() === 'faction' ? THEMES.red : THEMES.purple);

const TEXT_LIMIT = 3900; // Discord allows 4000 characters of text per Components V2 message
const COMPONENT_LIMIT = 40; // ...and 40 components in total (nested ones included)

/**
 * A purple Components V2 container (red when the faction bot builds it).
 *   new Card().title('Hello', 'sparkle').sep().text('Body').buttons(btn(...))
 */
export class Card {
  constructor(color = theme().primary) {
    this.container = new ContainerBuilder().setAccentColor(color);
    this.usedText = 0;
    this.usedComponents = 1;
  }

  #fits(n) {
    return this.usedComponents + n <= COMPONENT_LIMIT;
  }

  #fit(raw, reserve = 160) {
    let text = Array.isArray(raw) ? raw.filter(Boolean).join('\n') : String(raw ?? '');
    if (!text.trim()) return null;
    const room = TEXT_LIMIT - reserve - this.usedText;
    if (room < 24) return null;
    if (text.length > room) text = `${text.slice(0, room - 1)}…`;
    this.usedText += text.length;
    return text;
  }

  text(raw) {
    if (!this.#fits(1)) return this;
    const t = this.#fit(raw);
    if (t) {
      this.container.addTextDisplayComponents(new TextDisplayBuilder().setContent(t));
      this.usedComponents += 1;
    }
    return this;
  }

  title(title, icon, subtitle) {
    return this.text(`## ${icon ? `${e(icon)} ` : ''}${title}${subtitle ? `\n-# ${subtitle}` : ''}`);
  }

  sep({ divider = true, large = false } = {}) {
    if (!this.#fits(1)) return this;
    this.container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(divider).setSpacing(large ? SeparatorSpacingSize.Large : SeparatorSpacingSize.Small),
    );
    this.usedComponents += 1;
    return this;
  }

  /** Text with a thumbnail image or a button on the right. Falls back to plain text. */
  section(raw, { thumbnail, button } = {}) {
    const hasThumb = typeof thumbnail === 'string' && /^https?:\/\//.test(thumbnail);
    if (!hasThumb && !button) return this.text(raw);
    if (!this.#fits(3)) return this;
    const t = this.#fit(raw);
    if (!t) return this;
    const section = new SectionBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(t));
    if (hasThumb) section.setThumbnailAccessory(new ThumbnailBuilder().setURL(thumbnail));
    else section.setButtonAccessory(button);
    this.container.addSectionComponents(section);
    this.usedComponents += 3;
    return this;
  }

  /** Images: web links, or attachment://name for a file sent with the message */
  gallery(urls) {
    const list = urls.filter((u) => typeof u === 'string' && /^(https?|attachment):\/\//.test(u)).slice(0, 10);
    if (!list.length || !this.#fits(1)) return this;
    this.container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(...list.map((url) => new MediaGalleryItemBuilder().setURL(url))),
    );
    this.usedComponents += 1;
    return this;
  }

  buttons(...btns) {
    const list = btns.flat().filter(Boolean).slice(0, 5);
    if (!list.length || !this.#fits(1 + list.length)) return this;
    this.container.addActionRowComponents(new ActionRowBuilder().addComponents(...list));
    this.usedComponents += 1 + list.length;
    return this;
  }

  /** A select menu (string / role / channel) on its own row */
  select(menu) {
    if (!menu || !this.#fits(2)) return this;
    this.container.addActionRowComponents(new ActionRowBuilder().addComponents(menu));
    this.usedComponents += 2;
    return this;
  }

  /**
   * The Da Trenches banner: SERVER_BANNER_URL if you set one, otherwise assets/banner.webp (sent with the message).
   * The faction bot uses the red one, assets/banner-red.png.
   */
  banner() {
    if (activeSet() === 'faction') {
      if (!fs.existsSync(RED_BANNER_FILE)) return this;
      this.files = [{ attachment: RED_BANNER_FILE, name: RED_BANNER_NAME }];
      return this.gallery([`attachment://${RED_BANNER_NAME}`]);
    }
    if (/^https?:\/\//.test(config.fivem.bannerUrl)) return this.gallery([config.fivem.bannerUrl]);
    if (!bannerHash()) return this;
    this.files = [{ attachment: BANNER_FILE, name: BANNER_NAME }];
    return this.gallery([`attachment://${BANNER_NAME}`]);
  }

  /** Show an uploaded attachment (Components V2 messages only display files referenced like this) */
  file(name) {
    if (!this.#fits(1)) return this;
    this.container.addFileComponents(new FileBuilder().setURL(`attachment://${name}`));
    this.usedComponents += 1;
    return this;
  }

  footer(text) {
    if (!this.#fits(1)) return this;
    const t = this.#fit(`-# ${text}`, 0);
    if (t) {
      this.container.addTextDisplayComponents(new TextDisplayBuilder().setContent(t));
      this.usedComponents += 1;
    }
    return this;
  }

  /** brand: add the brand line at the bottom (v2() does this for the last card of every message) */
  build({ brand = false } = {}) {
    if (brand && !this.branded) {
      this.branded = true; // building the same card twice never adds a second brand line
      const line = brandLine();
      if (line) this.footer(line);
    }
    return this.container;
  }
}

/**
 * Message payload for send / reply / edit / update. The last card gets the brand line.
 * upload: false = the message already has the cards' files (e.g. the banner), so an edit doesn't send them again.
 */
export function v2(cards, { ephemeral = false, files, upload = true } = {}) {
  const all = Array.isArray(cards) ? cards : [cards];
  const list = all.map((c, i) => (c instanceof Card ? c.build({ brand: i === all.length - 1 }) : c));
  const payload = {
    components: list,
    flags: MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0),
    allowedMentions: { parse: [] },
  };
  const attach = [...(files ?? []), ...(upload ? all.flatMap((c) => c?.files ?? []) : [])];
  if (attach.length) payload.files = [...new Map(attach.map((f) => [f.name, f])).values()];
  return payload;
}

export function btn(customId, label, { style = ButtonStyle.Secondary, emoji, disabled = false } = {}) {
  const b = new ButtonBuilder().setCustomId(customId).setStyle(style).setDisabled(disabled);
  if (label) b.setLabel(label);
  if (emoji) b.setEmoji(eObj(emoji));
  return b;
}

export function linkBtn(url, label, emoji) {
  const b = new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel(label);
  if (emoji) b.setEmoji(eObj(emoji));
  return b;
}

const NOTICE_ICONS = { ok: 'check', error: 'cross', warn: 'warning', info: 'info' };

/** Quick one-off card: notice('ok', 'Saved', 'Your settings were saved.') */
export function notice(kind, title, body) {
  const k = NOTICE_ICONS[kind] ? kind : 'info';
  return new Card(theme()[k]).title(title, NOTICE_ICONS[k]).text(body);
}

export const reply = (interaction, kind, title, body) =>
  interaction.reply(v2(notice(kind, title, body), { ephemeral: true }));
