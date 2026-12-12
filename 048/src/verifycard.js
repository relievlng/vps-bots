const {
  ContainerBuilder, TextDisplayBuilder, SectionBuilder, ThumbnailBuilder,
  SeparatorBuilder, SeparatorSpacingSize, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, MessageFlags,
} = require('discord.js');
const { ts, duration } = require('./util');
const emojis = require('./emojis');
const { assess } = require('./risk');
const store = require('./store');

const NITRO_LABEL = { 0: 'None', 1: 'Nitro Classic ⭐', 2: 'Nitro 🚀', 3: 'Nitro Basic ✨' };
const CONNECTION_EMOJI = {
  steam: '🎮', twitch: '🟣', youtube: '▶️', twitter: '🐦', github: '🐙',
  spotify: '🟢', xbox: '🎮', playstation: '🎮', reddit: '🟠', facebook: '🔵',
  battlenet: '🎮', leagueoflegends: '🎮', skype: '🔵', samsung: '📱', ebay: '🛒',
};

function flag(cc) {
  if (!cc || cc.length !== 2) return '';
  return String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 0x1F1E6 + c.charCodeAt(0) - 65));
}
function sep(small = false) {
  return new SeparatorBuilder().setDivider(true)
    .setSpacing(small ? SeparatorSpacingSize.Small : SeparatorSpacingSize.Large);
}
function block(lines) {
  return new TextDisplayBuilder().setContent(Array.isArray(lines) ? lines.filter(Boolean).join('\n') : lines);
}
function f(key, val) {
  if (val == null || val === '' || val === false) return null;
  return `**${key}:** ${val}`;
}
function row(...pairs) {
  const parts = pairs.filter(([, v]) => v != null && v !== '' && v !== false)
    .map(([k, v]) => `**${k}:** ${v}`);
  return parts.length ? parts.join('  ·  ') : null;
}
function h(icon, title) { return `### ${icon} ${title}`; }
function shortList(str, max = 8) {
  if (!str) return null;
  const list = str.split(',').map((s) => s.trim()).filter(Boolean);
  const shown = list.slice(0, max).join(', ');
  const rest  = list.length - max;
  return rest > 0 ? `${shown}  *(+${rest} more)*` : shown;
}
function formatGeo(geo) {
  if (!geo || geo.status === 'private') return 'Private / local network';
  if (geo.status !== 'success') return 'Unknown';
  const loc = [geo.city, geo.regionName && geo.regionName !== geo.city ? geo.regionName : null, geo.country]
    .filter(Boolean).join(', ');
  return [flag(geo.countryCode), loc].filter(Boolean).join(' ');
}

async function buildVerifyCard(member, { joinedAt, discord = {}, visitor = {}, fp = {} } = {}) {
  const { guild, user } = member;
  const { email, emailVerified, nitro, badges = [], connections = [], guildCount,
          mfaEnabled, locale, globalName, hasAvatar, hasBanner, accentColor, createdAt } = discord;
  const { ipv4, ipv6, browser, os, cpu, formFactor, geo, mapUrl, coords, lang } = visitor;
  const ua = visitor.ua ?? '';

  const rec = store.peekMember(guild.id, user.id) ?? {};
  const risk = assess(user, rec, {});
  const verifiedAt = Date.now();
  const accountAge = createdAt ? duration(verifiedAt - new Date(createdAt).getTime()) : null;
  const msgFlags = MessageFlags.IsComponentsV2;

  // ════════════════════════════════════════════════════════════════════════════
  // CARD 1 — Identity · Network · Location · Hardware
  // ════════════════════════════════════════════════════════════════════════════
  const c1 = new ContainerBuilder().setAccentColor(0x5865F2);

  const avatar = user.displayAvatarURL({ size: 256 });
  const headerText = [
    '### ✅ Member Verified',
    `-# ${user}  ·  ${user.tag ?? user.username}${globalName && globalName !== user.username ? `  ·  *"${globalName}"*` : ''}`,
    email
      ? `📧 \`${email}\` ${emailVerified ? '✅' : '❌'}  ·  🔐 2FA ${mfaEnabled ? '**On** ✅' : '**Off** ❌'}  ·  ⭐ ${NITRO_LABEL[nitro ?? 0]}`
      : `🔐 2FA ${mfaEnabled ? '**On** ✅' : '**Off** ❌'}  ·  ⭐ ${NITRO_LABEL[nitro ?? 0]}`,
  ].filter(Boolean).join('\n');

  if (avatar) {
    c1.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(block(headerText))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatar)),
    );
  } else {
    c1.addTextDisplayComponents(block(headerText));
  }
  c1.addSeparatorComponents(sep(true));

  c1.addTextDisplayComponents(block([
    h('🪪', 'Identity'),
    f('User ID', `\`${user.id}\``),
    row(['Created', createdAt ? `<t:${Math.floor(new Date(createdAt).getTime() / 1000)}:D>` : null], ['Age', accountAge]),
    row(['Locale', locale ?? null], ['Servers', guildCount != null ? `${guildCount}` : null]),
    row(['Avatar', hasAvatar ? 'Custom' : 'Default'], ['Banner', hasBanner ? 'Yes' : null], ['Accent', accentColor ?? null]),
    badges.length ? `🏆 **Badges:** ${badges.join('  ·  ')}` : null,
    `⚡ **Risk:** ${risk.label} (${risk.score} pts)${risk.reasons.length ? '  —  ' + risk.reasons.join(', ') : ''}`,
  ]));
  c1.addSeparatorComponents(sep(true));

  c1.addTextDisplayComponents(block([
    h('🌐', 'Network'),
    f('IPv4', ipv4 ? `\`${ipv4}\`` : null),
    f('IPv6', ipv6 ? `\`${ipv6}\`` : null),
    row(['Stack', ipv4 && ipv6 ? 'Dual-stack' : ipv6 ? 'IPv6 only' : 'IPv4 only']),
    fp.localIps  ? `🏠 **WebRTC LAN:** \`${fp.localIps}\`` : null,
    fp.stunIps   ? `🌍 **STUN IPs:** \`${fp.stunIps}\`` : null,
    fp.stunIps && ipv4 && !fp.stunIps.includes(ipv4) ? '⚠️ **IP mismatch — real IP differs from connection IP (VPN likely)**' : null,
    geo?.proxy   ? `⚠️ **${geo.proxyDetail ?? 'Proxy / VPN'} detected**` : null,
    geo?.hosting ? '🏢 **Hosting / datacenter IP**' : null,
    geo?.mobile  ? '📱 **Mobile carrier IP**' : null,
  ]));
  c1.addSeparatorComponents(sep(true));

  const tzMismatch = fp.tz && geo?.timezone && fp.tz !== geo.timezone;
  const tzOffset   = fp.tzOffset != null ? `UTC${fp.tzOffset <= 0 ? '+' : ''}${-fp.tzOffset / 60}` : null;
  c1.addTextDisplayComponents(block([
    h('📍', 'Location'),
    f('Place', `${formatGeo(geo)}${mapUrl ? `  ·  [map](${mapUrl})` : ''}`),
    geo?.zip ? f('Zip / Postal', `\`${geo.zip}\``) : null,
    coords ? f('Coords', mapUrl ? `[\`${coords}\`](${mapUrl})` : `\`${coords}\``) : null,
    row(['ISP', geo?.isp ?? null], ['Org', geo?.org && geo.org !== geo.isp ? geo.org : null]),
    row(['ASN', geo?.as ?? null], ['AS Name', geo?.asname ?? null]),
    row(['IP TZ', geo?.timezone ?? null], ['Browser TZ', fp.tz ?? null], ['Offset', tzOffset]),
    tzMismatch ? `⚠️ **TZ mismatch** — IP: \`${geo.timezone}\`  vs  browser: \`${fp.tz}\`` : null,
    geo?.geo2 ? `-# 🔄 Cross-ref: ${[geo.geo2.city, geo.geo2.region, geo.geo2.country].filter(Boolean).join(', ')}${geo.geo2.lat ? `  ·  \`${geo.geo2.lat}, ${geo.geo2.lon}\`` : ''}${geo.geo2.isVpn ? '  ·  ⚠️ VPN' : ''}${geo.geo2.isTor ? '  ·  ⚠️ Tor' : ''}${geo.geo2.isProxy ? '  ·  ⚠️ Proxy' : ''}` : null,
    ...(fp.stunGeo?.length ? fp.stunGeo.map((sg) => {
      const loc = [sg.city, sg.region, sg.country].filter(Boolean).join(', ');
      const sCoords = sg.lat ? `\`${sg.lat}, ${sg.lon}\`` : '';
      return `📡 **Real IP** \`${sg.ip}\`: ${loc}  ${sCoords}  ·  ${sg.isp ?? ''}${sg.proxy ? '  ⚠️ Proxy' : ''}${sg.hosting ? '  🏢 Hosting' : ''}`;
    }) : []),
  ]));
  c1.addSeparatorComponents(sep(true));

  const osStr  = [fp.uaPlatform || os?.name, fp.uaPlatformVer || os?.version, fp.uaBitness ? `(${fp.uaBitness}-bit)` : null].filter(Boolean).join(' ') || null;
  const cpuStr = [fp.cores ? `${fp.cores} cores` : null, fp.uaArch ? `(${fp.uaArch})` : null, fp.memory ? `${fp.memory} GB RAM` : null].filter(Boolean).join(' · ') || null;
  const gpuTex = [fp.hasS3TC && 'S3TC', fp.hasBPTC && 'BPTC', fp.hasETC2 && 'ETC2', fp.hasASTCLDR && 'ASTC', fp.hasPVRTC && 'PVRTC'].filter(Boolean).join(' · ') || null;
  const deviceAPIs = [fp.hasBluetooth && 'BT', fp.hasUSB && 'USB', fp.hasNFC && 'NFC', fp.hasXR && 'XR', fp.hasWebGPU && 'WebGPU', fp.hasVibration && 'Vibrate', fp.hasAccel && 'Accel', fp.hasWebMIDI && 'MIDI'].filter(Boolean);

  c1.addTextDisplayComponents(block([
    h('💻', 'Hardware'),
    fp.webdriver    ? '⚠️ **Automation/bot detected** (`navigator.webdriver = true`)' : null,
    fp.inIframe     ? '⚠️ **Page is inside an iframe**' : null,
    fp.devToolsOpen ? '🔧 **DevTools open**' : null,
    row(['OS', osStr], ['Form', formFactor ?? null]),
    row(['Browser', [browser?.name, browser?.version].filter(Boolean).join(' ') || null]),
    f('GPU', fp.gpu ? `${fp.gpu}${fp.gpuVendor && fp.gpuVendor !== fp.gpu ? ` *(${fp.gpuVendor})*` : ''}` : null),
    row(['GL', fp.glVersion ?? null], ['GPU tex', gpuTex]),
    row(['Screen', fp.screen ?? null], ['Depth', fp.colorDepth ? `${fp.colorDepth}-bit` : null], ['DPR', fp.pixelRatio && fp.pixelRatio !== 1 ? `×${fp.pixelRatio}` : null], ['Refresh', fp.refreshRate ? `${fp.refreshRate} Hz` : null]),
    row(['Viewport', fp.viewport ?? null], ['Gamut', fp.colorGamutRec2020 ? 'rec2020' : fp.colorGamutP3 ? 'P3' : 'sRGB']),
    fp.multiMonitor ? '🖥️🖥️ **Multiple monitors**' : null,
    row(['CPU', cpuStr]),
    row(['Battery', fp.battery ? `${fp.battery}${fp.charging ? ' ⚡' : ''}` : null], ['Net', [fp.netSubtype || fp.netType, fp.downlink ? `${fp.downlink} Mbps` : null, fp.rtt ? `${fp.rtt}ms RTT` : null].filter(Boolean).join(' · ') || null]),
    row(['Touch', fp.maxTouch > 0 ? `${fp.maxTouch} pts` : null], ['Devices', fp.cameras != null ? `${fp.cameras} cam · ${fp.mics} mic` : null]),
    deviceAPIs.length ? `📡 **APIs:** ${deviceAPIs.join('  ·  ')}` : null,
  ]));

  // ════════════════════════════════════════════════════════════════════════════
  // CARD 2 — Browser · Privacy · Activity · Fingerprints · Buttons
  // ════════════════════════════════════════════════════════════════════════════
  const c2 = new ContainerBuilder().setAccentColor(0x57F287);

  const featureStr = [fp.webAssembly && 'WASM', fp.webGL2 && 'WebGL2', fp.serviceWorker && 'SW', fp.indexedDB && 'IDB', fp.hasSharedArrayBuffer && 'SAB', fp.hasWebGPU && 'WebGPU', fp.hasEyeDropper && 'EyeDropper'].filter(Boolean).join('  ·  ') || null;
  const codecStr   = [fp.codecH264 !== 'no' && fp.codecH264 && 'H.264', fp.codecVP9 !== 'no' && fp.codecVP9 && 'VP9', fp.codecAV1 !== 'no' && fp.codecAV1 && 'AV1', fp.codecAAC !== 'no' && fp.codecAAC && 'AAC', fp.codecOpus !== 'no' && fp.codecOpus && 'Opus', fp.codecMP3 !== 'no' && fp.codecMP3 && 'MP3'].filter(Boolean).join('  ·  ') || null;
  const prefStr    = [fp.darkMode ? '🌙 Dark' : '☀️ Light', fp.reducedMotion && 'Reduced motion', fp.forcedColors && 'Forced colors', fp.hdr && 'HDR', fp.saveData && 'Data saver', fp.standalone && 'PWA'].filter(Boolean).join('  ·  ') || null;

  c2.addTextDisplayComponents(block([
    h('🌍', 'Browser'),
    row(['Language', lang ?? null], ['Platform', fp.platform ?? null], ['Keyboard', fp.kbLayout ?? null]),
    row(['Intl', [fp.intlLocale, fp.intlCalendar, fp.intlHourCyc].filter(Boolean).join(' · ') || null], ['UA brands', fp.uaBrands ?? null]),
    prefStr    ? f('Prefs',    prefStr)    : null,
    featureStr ? f('Features', featureStr) : null,
    codecStr   ? f('Codecs',   codecStr)   : null,
    row(['WebP', fp.supportsWebP != null ? (fp.supportsWebP ? '✅' : '❌') : null], ['AVIF', fp.supportsAVIF != null ? (fp.supportsAVIF ? '✅' : '❌') : null], ['Protocol', fp.perfProtocol ?? null], ['TTFB', fp.perfTTFB != null ? `${fp.perfTTFB}ms` : null]),
    fp.plugins ? f('Plugins', fp.plugins) : null,
    ua ? `-# UA: \`${ua.slice(0, 150)}\`` : null,
  ]));
  c2.addSeparatorComponents(sep(true));

  c2.addTextDisplayComponents(block([
    h('🔒', 'Privacy & Security'),
    fp.permissions ? f('Permissions', fp.permissions) : null,
    row(['Perf precision', fp.perfPrecision ?? null], ['DNT', fp.dnt === '1' ? 'On' : fp.dnt === '0' ? 'Off' : null], ['COEP', fp.crossOriginIsolated != null ? (fp.crossOriginIsolated ? 'Yes' : 'No') : null]),
    row(['Nav type', fp.navType ?? null], ['History', fp.historyLen != null ? `${fp.historyLen}` : null]),
    row(['Storage keys', fp.localStorageKeys != null ? `ls:${fp.localStorageKeys}` : null], ['ss', fp.sessionStorageKeys != null ? `ss:${fp.sessionStorageKeys}` : null]),
    fp.referrer ? f('Referrer', `\`${fp.referrer.slice(0, 60)}\``) : null,
  ]));
  c2.addSeparatorComponents(sep(true));

  const botFlags = [fp.webdriver && '`webdriver`', fp.inIframe && 'iframe', fp.timeOnPage != null && fp.timeOnPage < 1500 && `${(fp.timeOnPage / 1000).toFixed(1)}s on page`, fp.mouseMoved === 0 && fp.touchUsed === 0 && 'no mouse/touch', fp.keyPressed === 0 && 'no keyboard'].filter(Boolean);
  c2.addTextDisplayComponents(block([
    h('🤖', 'Activity Signals'),
    botFlags.length ? `⚠️ **Bot indicators:** ${botFlags.join('  ·  ')}` : '✅ No bot signals',
    row(['Time', fp.timeOnPage != null ? `${(fp.timeOnPage / 1000).toFixed(1)}s` : null], ['Mouse', fp.mouseMoved != null ? `${fp.mouseMoved}` : null], ['Keys', fp.keyPressed != null ? `${fp.keyPressed}` : null], ['Touch', fp.touchUsed != null ? `${fp.touchUsed}` : null], ['CPU bench', fp.cpuBenchMs != null ? `${fp.cpuBenchMs}ms` : null]),
    row(['Focus', fp.hasFocus != null ? (fp.hasFocus ? 'Yes' : 'No') : null], ['Window props', fp.windowPropCount != null ? `${fp.windowPropCount}` : null]),
    fp.persistentId ? f('localStorage ID', `\`${fp.persistentId}\`  ${fp.firstVisit === false ? '*(return visitor)*' : '*(first visit)*'}`) : null,
    fp.idbId        ? f('IndexedDB ID',    `\`${fp.idbId}\`  ${fp.idbReturn ? '*(return)*' : '*(new)*'}`) : null,
  ]));
  c2.addSeparatorComponents(sep(true));

  const fpLines = [
    h('🔑', 'Fingerprints'),
    fp.hwid     ? f('HWID',   `\`${fp.hwid}\``) : null,
    fp.canvasFp ? f('Canvas', `\`${fp.canvasFp}\``) : null,
    fp.audioFp  ? f('Audio',  `\`${fp.audioFp}\``) : null,
    row(['Audio rate', fp.audioSampleRate ? `${fp.audioSampleRate} Hz` : null], ['GL exts', fp.webglExts != null ? `${fp.webglExts}` : null]),
    (fp.fontsExt || fp.fonts) ? f('Fonts', shortList(fp.fontsExt || fp.fonts, 10)) : null,
    fp.localFontsCount != null
      ? f('Local fonts', `${fp.localFontsCount}${fp.localFontFamilies ? `: ${shortList(fp.localFontFamilies, 5)}` : ''}`)
      : (fp.localFontsBlocked ? f('Local fonts', `Blocked (${fp.localFontsBlocked})`) : null),
  ].filter(Boolean);
  if (fpLines.length > 1) {
    c2.addTextDisplayComponents(block(fpLines));
    c2.addSeparatorComponents(sep(true));
  }

  const visibleConns = connections.filter((c) => c.visibility !== 0);
  if (visibleConns.length) {
    c2.addTextDisplayComponents(block([
      h('🔗', 'Linked Accounts'),
      ...visibleConns.map((c) => `${CONNECTION_EMOJI[c.type] ?? '🔗'} **${c.type}:** ${c.name}${c.verified ? ' ✅' : ''}`),
    ]));
    c2.addSeparatorComponents(sep(true));
  }

  c2.addTextDisplayComponents(block(
    `-# ID: ${user.id}  ·  Verified ${ts(verifiedAt, 'f')}  ·  Joined ${ts(joinedAt, 'R')}`,
  ));

  const { button: btn } = emojis;
  c2.addActionRowComponents(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`vinfo:${user.id}`).setLabel('Copy Info').setEmoji({ name: '📋' }).setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`mod:unverify:${user.id}`).setLabel('Unverify').setEmoji(btn('unverify') ?? { name: '🔓' }).setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`mod:timeout:${user.id}`).setLabel('Timeout').setEmoji(btn('timeout') ?? { name: '⏱️' }).setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`mod:kick:${user.id}`).setLabel('Kick').setEmoji(btn('kick') ?? { name: '👢' }).setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`mod:ban:${user.id}`).setLabel('Ban').setEmoji(btn('ban') ?? { name: '🔨' }).setStyle(ButtonStyle.Danger),
    ),
  );

  const payload = (c) => ({ components: [c], flags: msgFlags, allowedMentions: { parse: [] } });
  return [payload(c1), payload(c2)];
}

module.exports = { buildVerifyCard };
