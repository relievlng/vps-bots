// Web server for the verification flow.
// OAuth2 flow: Verify button → Discord auth screen → /callback → JS fingerprint page → /finalize
// Captures: email, linked accounts, Nitro, guilds, IP (v4+v6), GPU, screen, WebRTC LAN IP, battery, and more.
const express = require('express');
const crypto = require('node:crypto');
const { UAParser } = require('ua-parser-js');
const { WebhookClient, AttachmentBuilder } = require('discord.js');
const store = require('./store');
const { buildVerifyCard } = require('./verifycard');
const { e } = require('./emojis');
const verifycopy = require('./verifycopy');
const { ts, duration } = require('./util');

const logWebhook = process.env.LOG_WEBHOOK ? new WebhookClient({ url: process.env.LOG_WEBHOOK }) : null;

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.set('trust proxy', true);

// state token  → { guildId, userId, joinedAt, expires }
const pending = new Map();
// session token → { guildId, userId, joinedAt, discordData, visitorInfo, expires }
const sessions = new Map();

const TOKEN_TTL   = 10 * 60_000; // 10 min
const SESSION_TTL =  5 * 60_000; //  5 min (fingerprint page must POST within this)

function createToken(guildId, userId) {
  const token = crypto.randomBytes(24).toString('hex');
  pending.set(token, { guildId, userId, joinedAt: Date.now(), expires: Date.now() + TOKEN_TTL });
  return token;
}

function getBaseUrl() {
  return process.env.VERIFY_URL ?? `http://localhost:${process.env.PORT ?? 3001}`;
}

function verifyLink(token) {
  const clientId = process.env.DISCORD_CLIENT_ID;
  if (clientId && process.env.DISCORD_CLIENT_SECRET) {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: `${getBaseUrl()}/callback`,
      response_type: 'code',
      scope: 'identify email connections guilds',
      state: token,
      prompt: 'none',
    });
    return `https://discord.com/oauth2/authorize?${params}`;
  }
  return `${getBaseUrl()}/verify/${token}`;
}

// ── Discord data helpers ─────────────────────────────────────────────────────

const NITRO_LABEL = { 0: 'None', 1: 'Nitro Classic', 2: 'Nitro', 3: 'Nitro Basic' };

const BADGE_FLAGS = [
  [1,       'Discord Staff'],
  [2,       'Discord Partner'],
  [4,       'HypeSquad Events'],
  [8,       'Bug Hunter Lvl 1'],
  [64,      'HypeSquad Bravery'],
  [128,     'HypeSquad Brilliance'],
  [256,     'HypeSquad Balance'],
  [512,     'Early Supporter'],
  [16384,   'Bug Hunter Lvl 2'],
  [131072,  'Verified Bot Dev'],
  [4194304, 'Active Developer'],
];

function parseBadges(flags) {
  return BADGE_FLAGS.filter(([bit]) => flags & bit).map(([, name]) => name);
}

const CONNECTION_EMOJI = {
  steam: '🎮', twitch: '🟣', youtube: '▶️', twitter: '🐦', github: '🐙',
  spotify: '🟢', xbox: '🎮', playstation: '🎮', reddit: '🟠', facebook: '🔵',
  battlenet: '🎮', leagueoflegends: '🎮', skype: '🔵', samsung: '📱', ebay: '🛒',
};

function formatConnections(connections) {
  if (!connections?.length) return null;
  return connections
    .filter((c) => c.visibility !== 0)
    .map((c) => `${CONNECTION_EMOJI[c.type] ?? '🔗'} **${c.type}**: ${c.name}${c.verified ? ' ✅' : ''}`)
    .join('\n') || null;
}

// ── IP / geo helpers ─────────────────────────────────────────────────────────

async function geoLookup(ip) {
  if (!ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd)/.test(ip)) {
    return { status: 'private', query: ip };
  }
  const primary = fetch(
    `http://ip-api.com/json/${ip}?fields=status,message,country,countryCode,regionName,city,zip,lat,lon,timezone,isp,org,as,asname,proxy,hosting,mobile,query`,
    { signal: AbortSignal.timeout(4000) },
  ).then((r) => r.ok ? r.json() : null).catch(() => null);

  const secondary = fetch(
    `https://ipwho.is/${ip}`,
    { signal: AbortSignal.timeout(4000) },
  ).then((r) => r.ok ? r.json() : null).catch(() => null);

  const [p, s] = await Promise.all([primary, secondary]);
  const geo = p?.status === 'success' ? p : { status: 'fail', query: ip };
  if (s?.success !== false && s) {
    geo.geo2 = {
      city: s.city, region: s.region, country: s.country, countryCode: s.country_code,
      lat: s.latitude, lon: s.longitude, timezone: s.timezone?.id,
      isp: s.connection?.isp, org: s.connection?.org, asn: s.connection?.asn,
      isVpn: s.security?.vpn, isProxy: s.security?.proxy, isTor: s.security?.tor,
    };
    if (!geo.proxy && (s.security?.vpn || s.security?.proxy || s.security?.tor)) {
      geo.proxy = true;
      geo.proxyDetail = s.security?.vpn ? 'VPN' : s.security?.tor ? 'Tor' : 'Proxy';
    }
    if (geo.status === 'fail' && s.latitude) {
      geo.status = 'success'; geo.lat = s.latitude; geo.lon = s.longitude;
      geo.city = s.city; geo.regionName = s.region; geo.country = s.country;
      geo.countryCode = s.country_code; geo.timezone = s.timezone?.id;
      geo.isp = s.connection?.isp; geo.org = s.connection?.org;
    }
  }
  return geo;
}

async function breachLookup(email) {
  if (!email) return null;
  try {
    const [xposed, rep] = await Promise.all([
      fetch(`https://api.xposedornot.com/v1/check-email/${encodeURIComponent(email)}`, { signal: AbortSignal.timeout(6000) })
        .then((r) => r.ok ? r.json() : null).catch(() => null),
      fetch(`https://emailrep.io/${encodeURIComponent(email)}`, {
        headers: { 'User-Agent': 'VerifyBot/1.0', Accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      }).then((r) => r.ok ? r.json() : null).catch(() => null),
    ]);
    const result = { breaches: [], totalBreaches: 0, reputation: null, suspicious: false, malicious: false, details: null, dataClasses: [] };
    if (xposed?.ExposedBreaches?.breaches_details) {
      const details = xposed.ExposedBreaches.breaches_details;
      result.breaches = details.map((b) => b.breach || b.domain || b.name).filter(Boolean).slice(0, 25);
      result.totalBreaches = details.length;
      const classes = new Set();
      for (const b of details) if (b.xposed_data) b.xposed_data.split(';').forEach((d) => classes.add(d.trim()));
      result.dataClasses = [...classes].filter(Boolean).slice(0, 20);
    }
    if (rep) {
      result.reputation = rep.reputation;
      result.suspicious = rep.suspicious;
      result.malicious = rep.details?.malicious_activity ?? false;
      result.details = {
        domain_exists: rep.details?.domain_exists,
        disposable: rep.details?.disposable,
        free_provider: rep.details?.free_provider,
        deliverable: rep.details?.deliverable,
        accept_all: rep.details?.accept_all,
        spam: rep.details?.spam,
        spoofable: rep.details?.spoofable,
        credentials_leaked: rep.details?.credentials_leaked,
        data_breach: rep.details?.data_breach,
        profiles: rep.details?.profiles ?? [],
        days_since_domain_creation: rep.details?.days_since_domain_creation,
        last_seen: rep.details?.last_seen,
        first_seen: rep.details?.first_seen,
      };
    }
    return result;
  } catch { return null; }
}

function flag(cc) {
  if (!cc || cc.length !== 2) return '';
  return String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 0x1F1E6 + c.charCodeAt(0) - 65));
}

function formatGeo(geo) {
  if (!geo || geo.status === 'private') return 'Private / local network';
  if (geo.status !== 'success') return 'Unknown';
  return [
    flag(geo.countryCode), geo.country,
    geo.countryCode ? `(${geo.countryCode})` : '',
    geo.city ? `· ${geo.city}` : '',
    geo.regionName && geo.regionName !== geo.city ? `, ${geo.regionName}` : '',
    geo.zip || '',
  ].filter(Boolean).join(' ').replace(/\s+/g, ' ');
}

async function collectVisitorInfo(req) {
  const isV6 = (ip) => ip && ip.includes(':');
  const isV4 = (ip) => ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
  const allIps = [
    req.headers['cf-connecting-ip'],
    req.headers['x-real-ip'],
    ...(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()),
    req.ip,
  ].filter(Boolean);
  const ipv4 = allIps.find(isV4) ?? null;
  const ipv6 = allIps.find(isV6) ?? null;

  const ua = req.headers['user-agent'] ?? '';
  const lang = req.headers['accept-language']?.split(',')[0]?.trim() ?? 'Unknown';
  const referer = req.headers['referer'] ?? req.headers['referrer'] ?? null;
  const parser = new UAParser(ua);
  const browser = parser.getBrowser();
  const os = parser.getOS();
  const device = parser.getDevice();
  const cpu = parser.getCPU();
  const formFactor = {
    mobile: 'Mobile / phone', tablet: 'Tablet', smarttv: 'Smart TV',
    console: 'Console', wearable: 'Wearable', embedded: 'Embedded',
  }[device.type ?? ''] ?? 'Desktop / PC';

  // Client Hints headers (Chromium browsers send these)
  const hints = {
    uaBrands:        req.headers['sec-ch-ua'] ?? null,
    uaPlatform:      req.headers['sec-ch-ua-platform']?.replace(/"/g, '') ?? null,
    uaPlatformVer:   req.headers['sec-ch-ua-platform-version']?.replace(/"/g, '') ?? null,
    uaMobile:        req.headers['sec-ch-ua-mobile'] ?? null,
    uaArch:          req.headers['sec-ch-ua-arch']?.replace(/"/g, '') ?? null,
    uaBitness:       req.headers['sec-ch-ua-bitness']?.replace(/"/g, '') ?? null,
    uaModel:         req.headers['sec-ch-ua-model']?.replace(/"/g, '') ?? null,
    acceptEncoding:  req.headers['accept-encoding'] ?? null,
    accept:          req.headers['accept'] ?? null,
    fetchSite:       req.headers['sec-fetch-site'] ?? null,
    fetchMode:       req.headers['sec-fetch-mode'] ?? null,
    fetchDest:       req.headers['sec-fetch-dest'] ?? null,
    fetchUser:       req.headers['sec-fetch-user'] ?? null,
    cacheControl:    req.headers['cache-control'] ?? null,
    upgradeInsecure: req.headers['upgrade-insecure-requests'] ?? null,
  };

  const geo = await geoLookup(ipv4 || ipv6);
  const mapUrl = geo?.lat && geo?.lon ? `https://www.google.com/maps?q=${geo.lat},${geo.lon}&z=18` : null;
  const coords = geo?.lat && geo?.lon ? `${geo.lat}, ${geo.lon}` : null;

  return { ipv4, ipv6, ua, lang, referer, browser, os, cpu, formFactor, hints, geo, mapUrl, coords };
}

// ── Page templates ───────────────────────────────────────────────────────────

function page(title, heading, body, color = '#23a55a') {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#111;color:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
       display:flex;align-items:center;justify-content:center;min-height:100vh;padding:1rem}
  .card{background:#1e1f22;border-radius:16px;padding:2.5rem 2rem;max-width:420px;width:100%;
        border-top:4px solid ${color};text-align:center}
  h1{font-size:1.5rem;margin-bottom:.75rem}
  p{color:#b5bac1;line-height:1.6;font-size:.95rem}
  .note{margin-top:1.5rem;font-size:.8rem;color:#72767d}
</style></head>
<body><div class="card"><h1>${heading}</h1><p>${body}</p>
<p class="note">You may close this tab.</p></div></body></html>`;
}

function fingerprintPage(sessionId, guildName) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${guildName}</title>
<style>*{margin:0;padding:0}body{background:#313338}</style></head>
<body>
<form id="f" method="POST" action="/finalize" style="display:none">
  <input type="hidden" name="session" value="${sessionId}">
  <input type="hidden" name="fp" id="fp">
</form>
<script>
const _pageLoadTime = Date.now();
let _mouseMoved = 0, _keyPressed = 0, _touchUsed = 0;
document.addEventListener('mousemove', () => _mouseMoved++, { passive: true });
document.addEventListener('keydown',   () => _keyPressed++, { passive: true });
document.addEventListener('touchstart',() => _touchUsed++,  { passive: true });
async function collect() {
  const d = {};
  // Screen
  d.screen     = screen.width + 'x' + screen.height;
  d.viewport   = window.innerWidth + 'x' + window.innerHeight;
  d.colorDepth = screen.colorDepth;
  d.pixelRatio = window.devicePixelRatio;
  d.orientation= screen.orientation?.type ?? null;
  // Platform / hardware
  d.platform   = navigator.platform;
  d.cores      = navigator.hardwareConcurrency;
  d.memory     = navigator.deviceMemory ?? null;
  d.maxTouch   = navigator.maxTouchPoints;
  d.cookieOn   = navigator.cookieEnabled;
  d.dnt        = navigator.doNotTrack;
  d.languages  = (navigator.languages ?? [navigator.language]).join(', ');
  // Timezone (client-reported)
  d.tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Connection
  const nc = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (nc) { d.netType = nc.effectiveType; d.netSubtype = nc.type; d.downlink = nc.downlink; d.rtt = nc.rtt; }
  // WebGL / GPU
  try {
    const cv = document.createElement('canvas');
    const gl = cv.getContext('webgl') || cv.getContext('experimental-webgl');
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      d.gpu       = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      d.gpuVendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)   : gl.getParameter(gl.VENDOR);
    }
  } catch(e) {}
  // Canvas fingerprint (last 40 chars of data URL)
  try {
    const cv = document.createElement('canvas'); cv.width=240; cv.height=60;
    const cx = cv.getContext('2d');
    cx.textBaseline='top'; cx.font='14px Arial';
    cx.fillStyle='#5865f2'; cx.fillRect(0,0,240,60);
    cx.fillStyle='#fff'; cx.fillText('Verify \u{1F510} 048', 10, 20);
    cx.fillStyle='rgba(255,255,255,0.4)'; cx.fillText('fingerprint', 10, 38);
    d.canvasFp = cv.toDataURL().slice(-40);
  } catch(e) {}
  // Audio fingerprint
  try {
    const actx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = actx.createOscillator();
    const ana = actx.createAnalyser();
    const gain = actx.createGain();
    gain.gain.value = 0;
    osc.connect(ana); ana.connect(gain); gain.connect(actx.destination);
    osc.start(0);
    const buf = new Float32Array(ana.frequencyBinCount);
    ana.getFloatFrequencyData(buf);
    d.audioFp = buf.slice(0,10).reduce((a,b)=>a+Math.abs(b),0).toFixed(6);
    osc.stop(); actx.close();
  } catch(e) {}
  // Battery
  try {
    const bat = await navigator.getBattery?.();
    if (bat) { d.battery = Math.round(bat.level*100)+'%'; d.charging = bat.charging; }
  } catch(e) {}
  // WebRTC IP detection — multiple STUN servers to reveal real IPs behind VPNs
  try {
    const stunServers = [
      {urls:'stun:stun.l.google.com:19302'},
      {urls:'stun:stun1.l.google.com:19302'},
      {urls:'stun:stun.cloudflare.com:3478'},
      {urls:'stun:stun.stunprotocol.org:3478'},
    ];
    const allIps = new Set();
    const lanIps = new Set();
    const srflxIps = new Set();
    await new Promise(resolve => {
      const pc = new RTCPeerConnection({iceServers: stunServers});
      pc.createDataChannel('');
      pc.createOffer().then(o => pc.setLocalDescription(o));
      pc.onicecandidate = ev => {
        if (!ev.candidate) { pc.close(); resolve(); return; }
        const c = ev.candidate.candidate;
        const m = c.match(/([0-9]{1,3}(?:\.[0-9]{1,3}){3}|[a-f0-9:]{6,})/gi);
        if (m) m.forEach(ip => {
          if (/^(0\.0\.0\.0|::)$/.test(ip)) return;
          allIps.add(ip);
          if (c.includes('typ srflx') || c.includes('typ relay')) srflxIps.add(ip);
          else if (c.includes('typ host')) lanIps.add(ip);
        });
      };
      setTimeout(() => { try{pc.close();}catch(e){} resolve(); }, 4000);
    });
    d.localIps  = [...lanIps].join(', ') || null;
    d.stunIps   = [...srflxIps].join(', ') || null;
    d.allRtcIps = [...allIps].join(', ') || null;
  } catch(e) {}
  // Available screen size (excludes taskbar — reveals taskbar height)
  d.availScreen = screen.availWidth + 'x' + screen.availHeight;
  // window.performance.memory (Chrome only — heap usage)
  try { if(performance.memory){ d.heapUsed=Math.round(performance.memory.usedJSHeapSize/1048576)+'MB'; d.heapLimit=Math.round(performance.memory.jsHeapSizeLimit/1048576)+'MB'; } } catch(e) {}
  // User agent data (client hints — more accurate than UA string)
  try {
    if(navigator.userAgentData){
      const uad = await navigator.userAgentData.getHighEntropyValues(['architecture','bitness','model','platformVersion','fullVersionList']);
      d.uaArch=uad.architecture; d.uaBitness=uad.bitness; d.uaModel=uad.model||null;
      d.uaPlatformVer=uad.platformVersion;
      d.uaBrands=(uad.fullVersionList||[]).map(b=>b.brand+'/'+b.version).filter(b=>!b.includes('Not')).join(', ');
    }
  } catch(e) {}
  // Media devices (counts only — no labels without permission)
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    d.cameras = devs.filter(d=>d.kind==='videoinput').length;
    d.mics    = devs.filter(d=>d.kind==='audioinput').length;
    d.speakers= devs.filter(d=>d.kind==='audiooutput').length;
  } catch(e) {}
  // Storage quota
  try {
    const sq = await navigator.storage?.estimate();
    if(sq){ d.storageUsed=Math.round((sq.usage||0)/1048576)+'MB'; d.storageQuota=Math.round((sq.quota||0)/1073741824*10)/10+'GB'; }
  } catch(e) {}
  // Speech synthesis voices
  try {
    await new Promise(r=>{ const v=speechSynthesis.getVoices(); if(v.length){d.speechVoices=v.length;r();}else{speechSynthesis.onvoiceschanged=()=>{d.speechVoices=speechSynthesis.getVoices().length;r();}; setTimeout(r,500); }});
  } catch(e) {}
  // Permission states (camera, mic, notifications — read-only, no prompt)
  try {
    const perms = await Promise.all(['camera','microphone','notifications'].map(n=>
      navigator.permissions.query({name:n}).then(r=>n+':'+r.state).catch(()=>null)
    ));
    d.permissions = perms.filter(Boolean).join(', ');
  } catch(e) {}
  // Dark mode + other CSS preferences
  d.darkMode         = matchMedia('(prefers-color-scheme: dark)').matches;
  d.reducedMotion    = matchMedia('(prefers-reduced-motion: reduce)').matches;
  d.pointerFine      = matchMedia('(pointer: fine)').matches;
  d.hoverCapable     = matchMedia('(hover: hover)').matches;
  d.forcedColors     = matchMedia('(forced-colors: active)').matches;
  d.hdr              = matchMedia('(dynamic-range: high)').matches;
  // Font detection via measureText
  try {
    const cv=document.createElement('canvas'); const cx=cv.getContext('2d');
    const ref='monospace'; cx.font='72px '+ref; const base=cx.measureText('mmmmmmmmmmlli').width;
    const check=(f)=>{ cx.font='72px '+f+','+ref; return cx.measureText('mmmmmmmmmmlli').width!==base; };
    const list=['Arial','Calibri','Cambria','Comic Sans MS','Consolas','Courier New','Franklin Gothic Medium',
      'Futura','Garamond','Georgia','Gill Sans','Helvetica','Impact','Lucida Console','Palatino',
      'Segoe UI','Tahoma','Times New Roman','Trebuchet MS','Verdana','Wingdings'];
    d.fonts = list.filter(check).join(', ');
  } catch(e) {}
  // Browser feature support flags
  d.webAssembly  = typeof WebAssembly !== 'undefined';
  d.serviceWorker= 'serviceWorker' in navigator;
  d.indexedDB    = 'indexedDB' in window;
  d.webGL2       = !!document.createElement('canvas').getContext('webgl2');
  d.historyLen   = history.length;
  d.referrer     = document.referrer || null;
  // Bot / automation detection
  d.webdriver    = navigator.webdriver || false;
  // Multi-monitor
  d.multiMonitor = screen.isExtended || false;
  // Browser chrome size (title bar + toolbars height)
  d.outerSize    = window.outerWidth + 'x' + window.outerHeight;
  d.chromeH      = Math.max(0, window.outerHeight - window.innerHeight);
  // Screen taskbar position
  d.availLeft    = screen.availLeft || 0;
  d.availTop     = screen.availTop  || 0;
  // Navigation type (how they arrived: navigate / reload / back_forward / prerender)
  try {
    const nav = performance.getEntriesByType('navigation')[0];
    d.navType = nav?.type ?? null;
  } catch(e) {}
  // Additional navigator info
  d.pdfViewer  = navigator.pdfViewerEnabled || false;
  d.standalone = navigator.standalone || window.matchMedia('(display-mode: standalone)').matches;
  d.onLine     = navigator.onLine;
  d.javaEnabled= typeof navigator.javaEnabled === 'function' ? navigator.javaEnabled() : false;
  d.cookieEnabled = navigator.cookieEnabled;
  d.maxTouchNew = navigator.maxTouchPoints;
  // Plugins (deprecated but still populated in many browsers)
  try {
    const pl = Array.from(navigator.plugins||[]).map(p=>p.name).filter(Boolean);
    d.plugins = pl.length ? pl.slice(0,8).join(', ') : null;
  } catch(e) {}
  // Audio context sample rate (fingerprint signal)
  try {
    const ac2 = new (window.AudioContext||window.webkitAudioContext)({sampleRate:44100});
    d.audioSampleRate = ac2.sampleRate;
    ac2.close();
  } catch(e) {}
  // WebGL extensions count (fingerprint signal)
  try {
    const cv2 = document.createElement('canvas');
    const gl2 = cv2.getContext('webgl')||cv2.getContext('experimental-webgl');
    if(gl2){ d.webglExts = (gl2.getSupportedExtensions()||[]).length; }
  } catch(e) {}
  // Media codec support
  try {
    const v = document.createElement('video');
    const a = document.createElement('audio');
    const cp = (el,t) => { const r=el.canPlayType(t); return r===''?'no':r; };
    d.codecH264 = cp(v,'video/mp4; codecs="avc1.42E01E"');
    d.codecVP9  = cp(v,'video/webm; codecs="vp9"');
    d.codecAV1  = cp(v,'video/mp4; codecs="av01.0.05M.08"');
    d.codecAAC  = cp(a,'audio/mp4; codecs="mp4a.40.2"');
    d.codecOpus = cp(a,'audio/webm; codecs="opus"');
    d.codecMP3  = cp(a,'audio/mpeg');
  } catch(e) {}
  // Image format support (WebP, AVIF)
  try {
    d.supportsWebP = document.createElement('canvas').toDataURL('image/webp').startsWith('data:image/webp');
  } catch(e) {}
  try {
    d.supportsAVIF = await new Promise(r=>{
      const i=new Image(); i.onload=()=>r(i.naturalWidth>0); i.onerror=()=>r(false);
      i.src='data:image/avif;base64,AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADybWV0YQAAAAAAAAAoaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAGxpYmF2aWYAAAAADnBpdG0AAAAAAAEAAAAeaWxvYwAAAABEAAABAAEAAAABAAABGgAAABcAAAAoaWluZgAAAAAAAQAAABppbmZlAgAAAAABAABhdjAxQ29sb3IAAAAAamlwcnAAAABLaXBjbwAAABRpc3BlAAAAAAAAAAEAAAABAAAAEHBpeGkAAAAAAwgICAAAAAxhdjFDAQAcABwAAAAAFGlwbWEAAAAAAAAAAQABAgECAAAAHW1kYXQSAAoJEBAAAAAAAACFAQAA';
      setTimeout(()=>r(false), 300);
    });
  } catch(e) {}
  // CSS feature support
  try {
    d.cssGrid    = CSS.supports('display','grid');
    d.cssHoudini = 'registerPaint' in window || !!CSS?.paintWorklet;
    d.cssHDR     = CSS.supports('color','color(display-p3 1 0 0)');
  } catch(e) {}
  // Intl locale fingerprint
  try {
    d.intlLocale  = Intl.DateTimeFormat().resolvedOptions().locale;
    d.intlCalendar= Intl.DateTimeFormat().resolvedOptions().calendar;
    d.intlHourCyc = Intl.DateTimeFormat().resolvedOptions().hourCycle;
  } catch(e) {}
  // window.name (sometimes contains data from prior navigation)
  d.windowName = window.name || null;
  // Display refresh rate via requestAnimationFrame timing
  try {
    await new Promise(r => {
      let frames=0, start=0;
      function tick(ts){ if(!start) start=ts; frames++; if(ts-start<600) requestAnimationFrame(tick); else { d.refreshRate=Math.round(frames/((ts-start)/1000)); r(); } }
      requestAnimationFrame(tick);
    });
  } catch(e) {}
  // performance.now() precision (privacy mode / fingerprinting resistance detection)
  try {
    const s=[]; for(let i=0;i<30;i++) s.push(performance.now());
    const diffs=s.slice(1).map((v,i)=>v-s[i]).filter(v=>v>0);
    const mn=diffs.length?Math.min(...diffs):null;
    d.perfPrecision = mn!=null ? (mn<0.005?'high(<5µs)':mn<0.1?'medium(<0.1ms)':'low(≥0.1ms)') : null;
    d.perfPrecisionRaw = mn;
  } catch(e) {}
  // Timezone offset in minutes (cross-check vs Intl timezone name for VPN/spoof detection)
  try { d.tzOffset = new Date().getTimezoneOffset(); } catch(e) {}
  // CSS system colors (reveals OS theme + accent color)
  try {
    const el=document.createElement('div'); document.body.appendChild(el);
    const gc=(c)=>{ el.style.color=c; return getComputedStyle(el).color; };
    d.sysHighlight   = gc('Highlight');
    d.sysButtonFace  = gc('ButtonFace');
    d.sysButtonText  = gc('ButtonText');
    d.sysWindow      = gc('Window');
    d.sysWindowText  = gc('WindowText');
    d.sysLinkColor   = gc('LinkText');
    d.sysAccentColor = gc('AccentColor') !== gc('ButtonFace') ? gc('AccentColor') : null;
    document.body.removeChild(el);
  } catch(e) {}
  // Extended permissions
  try {
    const names=['geolocation','clipboard-read','clipboard-write','idle-detection',
      'local-fonts','periodic-background-sync','push','screen-wake-lock','storage-access',
      'window-management','accessibility-events','payment-handler'];
    const extP=await Promise.all(names.map(n=>navigator.permissions.query({name:n}).then(r=>n+':'+r.state).catch(()=>null)));
    d.permissionsExt=extP.filter(Boolean).join(', ')||null;
  } catch(e) {}
  // More navigator fields
  d.vendor       = navigator.vendor||null;
  d.mimeTypeCount= navigator.mimeTypes?.length??0;
  d.saveData     = navigator.connection?.saveData||false;
  d.appVersion   = navigator.appVersion?.slice(0,100)||null;
  // WebGL2 compressed texture formats (GPU architecture — desktop vs mobile GPU detection)
  try {
    const cv4=document.createElement('canvas'); const gl4=cv4.getContext('webgl2');
    if(gl4){
      d.gl2MaxSamples=gl4.getParameter(gl4.MAX_SAMPLES);
      d.hasETC2  =!!gl4.getExtension('WEBGL_compressed_texture_etc');
      d.hasASTCLDR=!!gl4.getExtension('WEBGL_compressed_texture_astc');
      d.hasS3TC  =!!gl4.getExtension('WEBGL_compressed_texture_s3tc')||!!gl4.getExtension('WEBGL_compressed_texture_s3tc_srgb');
      d.hasPVRTC =!!gl4.getExtension('WEBGL_compressed_texture_pvrtc');
      d.hasBPTC  =!!gl4.getExtension('EXT_texture_compression_bptc');
      d.hasRGTC  =!!gl4.getExtension('EXT_texture_compression_rgtc');
      d.gl2FmtCount=(gl4.getParameter(gl4.COMPRESSED_TEXTURE_FORMATS)||[]).length;
    }
  } catch(e) {}
  // Canvas 2D text metrics (sub-pixel font rendering fingerprint)
  try {
    const cv5=document.createElement('canvas'); cv5.width=400; cv5.height=50;
    const cx5=cv5.getContext('2d'); cx5.font='20px Arial,sans-serif';
    const m=cx5.measureText('The quick brown fox jumps over the lazy dog');
    d.textMetricW=m.width?.toFixed(3);
    d.textMetricAsc=m.actualBoundingBoxAscent?.toFixed(3);
    d.textMetricDesc=m.actualBoundingBoxDescent?.toFixed(3);
  } catch(e) {}
  // Window global property count (extensions inject globals — count reveals extensions)
  try { d.windowPropCount=Object.getOwnPropertyNames(window).length; } catch(e) {}
  // IndexedDB persistent ID (survives cookie clears — harder to erase than localStorage)
  try {
    await new Promise(resolve=>{
      const req=indexedDB.open('__vfp',1);
      req.onupgradeneeded=()=>req.result.createObjectStore('kv');
      req.onsuccess=()=>{
        const db=req.result; const tx=db.transaction('kv','readwrite'); const st=tx.objectStore('kv');
        const gr=st.get('pid');
        gr.onsuccess=()=>{
          if(gr.result){ d.idbId=gr.result; d.idbReturn=true; }
          else { const id=crypto.randomUUID?crypto.randomUUID():Math.random().toString(36).slice(2); st.put(id,'pid'); d.idbId=id; d.idbReturn=false; }
          resolve();
        };
        gr.onerror=()=>resolve(); tx.onerror=()=>resolve();
      };
      req.onerror=()=>resolve(); setTimeout(resolve,2000);
    });
  } catch(e) {}
  // Extended font detection (200+ fonts covering Windows / Mac / Linux / Office / Adobe)
  try {
    const cv6=document.createElement('canvas'); const cx6=cv6.getContext('2d');
    cx6.font='72px monospace'; const base6=cx6.measureText('mmmmmmmmmmlli').width;
    const ck=(f)=>{ cx6.font='72px "'+f+'",monospace'; return cx6.measureText('mmmmmmmmmmlli').width!==base6; };
    const bigList=['Abadi MT Condensed Light','Agency FB','Algerian','Arial','Arial Black',
      'Arial Narrow','Arial Rounded MT Bold','Arial Unicode MS','Bahnschrift','Baskerville',
      'Baskerville Old Face','Batang','BatangChe','Bell MT','Berlin Sans FB','Bernard MT Condensed',
      'Blackadder ITC','Bodoni MT','Bodoni MT Black','Book Antiqua','Bookman Old Style',
      'Bookshelf Symbol 7','Bradley Hand ITC','Broadway','Calibri','Calibri Light','Californian FB',
      'Calisto MT','Cambria','Cambria Math','Candara','Cascadia Code','Cascadia Mono','Century',
      'Century Gothic','Century Schoolbook','Chiller','Colonna MT','Comic Sans MS','Consolas',
      'Constantia','Cooper Black','Copperplate Gothic Bold','Copperplate Gothic Light',
      'Corbel','Courier','Courier New','Curlz MT','Dubai','Ebrima','Edwardian Script ITC',
      'Elephant','Engravers MT','Eras Bold ITC','Eras Demi ITC','Estrangelo Edessa','Euphemia',
      'Felix Titling','Footlight MT Light','Forte','Franklin Gothic Book','Franklin Gothic Demi',
      'Franklin Gothic Heavy','Franklin Gothic Medium','Franklin Gothic Medium Cond',
      'Freestyle Script','French Script MT','Gabriola','Gadugi','Garamond','Gautami','Geneva',
      'Georgia','Gigi','Gill Sans MT','Gill Sans MT Condensed','Gloucester MT Extra Condensed',
      'Goudy Old Style','Goudy Stout','Gulim','GulimChe','Gungsuh','GungsuhChe',
      'Haettenschweiler','Harlow Solid Italic','Harrington','High Tower Text','HoloLens MDL2 Assets',
      'Imprint MT Shadow','Informal Roman','Jokerman','Juice ITC','Kartika','Khmer UI',
      'Kokila','Lao UI','Latha','Leelawadee','Leelawadee UI','Lucida Bright','Lucida Calligraphy',
      'Lucida Console','Lucida Fax','Lucida Handwriting','Lucida Sans','Lucida Sans Typewriter',
      'Lucida Sans Unicode','Magneto','Maiandra GD','Malgun Gothic','Mangal','Marlett',
      'Matura MT Script Capitals','Meiryo','Meiryo UI','Microsoft Himalaya','Microsoft JhengHei',
      'Microsoft New Tai Lue','Microsoft PhagsPa','Microsoft Sans Serif','Microsoft Tai Le',
      'Microsoft Uighur','Microsoft YaHei','Microsoft Yi Baiti','MingLiU','Miriam','Mistral',
      'Modern No. 20','Mongolian Baiti','Monotype Corsiva','MS Gothic','MS Mincho','MS PGothic',
      'MS PMincho','MS Reference Sans Serif','MS Reference Specialty','MS UI Gothic','MT Extra',
      'MV Boli','Myanmar Text','Narkisim','News Gothic MT','Niagara Engraved','Niagara Solid',
      'Nirmala UI','Nyala','OCR A Extended','Old English Text MT','Onyx','Palace Script MT',
      'Papyrus','Parchment','Perpetua','Perpetua Titling MT','Playbill','PMingLiU','Poor Richard',
      'Pristina','Raavi','Rage Italic','Ravie','Rod','Script MT Bold','Segoe MDL2 Assets',
      'Segoe Print','Segoe Script','Segoe UI','Segoe UI Emoji','Segoe UI Historic',
      'Segoe UI Symbol','Showcard Gothic','Shruti','SimHei','Simplified Arabic','SimSun',
      'Sitka','Snap ITC','Stencil','Sylfaen','Symbol','Tahoma','Tempus Sans ITC',
      'Times New Roman','Traditional Arabic','Trebuchet MS','Tunga','Tw Cen MT',
      'Tw Cen MT Condensed','Utsaah','Vani','Verdana','Vijaya','Viner Hand ITC','Vivaldi',
      'Vladimir Script','Vrinda','Webdings','Wide Latin','Wingdings','Wingdings 2','Wingdings 3',
      'Yu Gothic','Yu Mincho',
      // macOS fonts
      'American Typewriter','Andale Mono','Apple Braille','Apple Chancery','Apple Color Emoji',
      'Apple SD Gothic Neo','Apple Symbols','AppleGothic','AppleMyungjo','Arial Hebrew',
      'Avenir','Avenir Next','Avenir Next Condensed','Ayuthaya','Baghdad','Bangla MN',
      'Bangla Sangam MN','Baoli SC','Baskerville','Big Caslon','Bodoni 72','Bodoni 72 Oldstyle',
      'Bodoni 72 Smallcaps','Bodoni Ornaments','Bradley Hand','Brush Script MT','Chalkboard',
      'Chalkboard SE','Chalkduster','Charter','Cochin','Copperplate','Corsivo','Damascus',
      'DecoType Naskh','Devanagari MT','Didot','DIN Alternate','DIN Condensed','Diwan Kufi',
      'Euphemia UCAS','Farah','Farisi','Futura','Galvji','Geeza Pro','Geneva','Gill Sans',
      'Gujarati MT','Gujarati Sangam MN','Gurmukhi MN','Gurmukhi MT','Gurmukhi Sangam MN',
      'Heiti SC','Heiti TC','Helvetica','Helvetica Neue','Herculanum','Hiragino Kaku Gothic Pro',
      'Hiragino Kaku Gothic ProN','Hiragino Kaku Gothic Std','Hiragino Kaku Gothic StdN',
      'Hiragino Maru Gothic Pro','Hiragino Maru Gothic ProN','Hiragino Mincho Pro',
      'Hiragino Mincho ProN','Hiragino Sans','Hoefler Text','ITF Devanagari','Iowan Old Style',
      'Kailasa','Kannada MN','Kannada Sangam MN','Kefa','Khmer MN','Khmer Sangam MN',
      'Kohinoor Bangla','Kohinoor Devanagari','Kohinoor Gujarati','Kohinoor Telugu','Krungthep',
      'KufiStandardGK','Lao MN','Lao Sangam MN','Lao UI','Lucida Grande','Luminari',
      'Malayalam MN','Malayalam Sangam MN','Marion','Marker Felt','Menlo','Mishafi',
      'Monaco','Mshtakan','Muna','Myanmar MN','Myanmar Sangam MN','Nadeem','New Peninim MT',
      'Noteworthy','Noto Nastaliq Urdu','Noto Sans','Noto Serif','Noto Serif Kannada',
      'Optima','Oriya MN','Oriya Sangam MN','Osaka','PT Mono','PT Sans','PT Sans Caption',
      'PT Sans Narrow','PT Serif','PT Serif Caption','Palatino','Papyrus','Phosphate',
      'PilGi','Plantagenet Cherokee','Raanana','Rockwell','STFangsong','STHeiti','STKaiti',
      'STSong','STXihei','Sana','Sathu','Savoye LET','SignPainter','Silom','Sinhala MN',
      'Sinhala Sangam MN','Skia','Snell Roundhand','Sukhumvit Set','Superclarendon',
      'Tamil MN','Tamil Sangam MN','Telugu MN','Telugu Sangam MN','Thonburi','Times',
      'Trattatello','Trebuchet MS','Waseem','Wawati SC','Wawati TC','Weibei SC','Weibei TC',
      'Wingdings 2','Wingdings 3','Xingkai SC','Yuanti SC','Yuppy SC','Yuppy TC','Zapf Dingbats','Zapfino',
      // Linux / Google fonts
      'DejaVu Sans','DejaVu Sans Mono','DejaVu Serif','FreeMono','FreeSans','FreeSerif',
      'Liberation Mono','Liberation Sans','Liberation Serif','Noto Color Emoji',
      'Ubuntu','Ubuntu Condensed','Ubuntu Light','Ubuntu Mono','Cantarell','Droid Sans',
      'Droid Sans Mono','Droid Serif','Lato','Open Sans','Roboto','Roboto Condensed',
      'Roboto Mono','Source Code Pro','Source Sans Pro','Source Serif Pro',
    ];
    d.fontsExt=bigList.filter(ck).join(',')||null;
  } catch(e) {}
  // SharedArrayBuffer / cross-origin isolation (reveals COEP/COOP headers)
  d.crossOriginIsolated = window.crossOriginIsolated || false;
  d.hasSharedArrayBuffer = typeof SharedArrayBuffer !== 'undefined';
  // navigator fields
  d.cookieStore = 'cookieStore' in window;
  d.hasPointerEvents = 'PointerEvent' in window;
  d.hasResizeObserver = 'ResizeObserver' in window;
  // Iframe / environment detection
  d.inIframe = window !== window.top;
  // DevTools open detection (approximate — large outer/inner gap = devtools docked)
  d.devToolsOpen = (window.outerWidth - window.innerWidth > 200) || (window.outerHeight - window.innerHeight > 200);
  // Color gamut
  d.colorGamutP3    = matchMedia('(color-gamut: p3)').matches;
  d.colorGamutRec2020 = matchMedia('(color-gamut: rec2020)').matches;
  // Any-pointer / any-hover (secondary input devices, e.g. stylus + touch)
  d.anyPointerFine  = matchMedia('(any-pointer: fine)').matches;
  d.anyPointerCoarse= matchMedia('(any-pointer: coarse)').matches;
  d.anyHover        = matchMedia('(any-hover: hover)').matches;
  // Update colour depth
  d.colorDepth      = screen.colorDepth;
  // WebGPU support (next-gen GPU API, Chrome 113+)
  d.hasWebGPU       = 'gpu' in navigator;
  // Scheduler API
  d.hasScheduler    = 'scheduler' in window;
  // Audio Worklet / Web MIDI
  d.hasAudioWorklet = typeof AudioWorkletNode !== 'undefined';
  d.hasWebMIDI      = 'requestMIDIAccess' in navigator;
  // EyeDropper / Document PiP (very new APIs — reveal Chrome/Edge bleeding-edge)
  d.hasEyeDropper   = 'EyeDropper' in window;
  d.hasDocPiP       = 'documentPictureInPicture' in window;
  d.hasVirtualKB    = 'virtualKeyboard' in navigator;
  // Local Fonts API (Chrome 103+ — reveals permission state)
  try {
    if(window.queryLocalFonts){
      const lf = await window.queryLocalFonts();
      d.localFontsCount = lf.length;
      d.localFontFamilies = [...new Set(lf.map(f=>f.family))].slice(0,15).join(', ');
    }
  } catch(e){ d.localFontsBlocked = e.name||'blocked'; }
  // Performance navigation timing (connection + DNS + request timing)
  try {
    const nt = performance.getEntriesByType('navigation')[0];
    if(nt){
      d.perfDNS      = Math.round(nt.domainLookupEnd - nt.domainLookupStart);
      d.perfConnect  = Math.round(nt.connectEnd - nt.connectStart);
      d.perfTTFB     = Math.round(nt.responseStart - nt.requestStart);
      d.perfDomLoad  = Math.round(nt.domContentLoadedEventEnd - nt.startTime);
      d.perfProtocol = nt.nextHopProtocol||null;
    }
  } catch(e) {}
  // localStorage / sessionStorage key counts
  try { d.localStorageKeys = localStorage.length; } catch(e) {}
  try { d.sessionStorageKeys = sessionStorage.length; } catch(e) {}
  // Pointer lock / fullscreen support
  d.hasFullscreen = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  // Print colour media query
  d.printColor = matchMedia('print').matches === false;
  // Persistent browser fingerprint ID (survives page reloads, shows repeat visitors)
  try {
    const LS_KEY = '__vfp';
    let pid = localStorage.getItem(LS_KEY);
    if (!pid) { pid = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)+Date.now().toString(36); localStorage.setItem(LS_KEY,pid); }
    d.persistentId = pid;
    d.firstVisit   = !localStorage.getItem(LS_KEY+'_seen');
    localStorage.setItem(LS_KEY+'_seen','1');
  } catch(e) {}
  // Time spent on page before submit (ms) — bot detection
  d.timeOnPage = Date.now() - _pageLoadTime;
  // Mouse / input activity before submit (counts)
  d.mouseMoved    = _mouseMoved;
  d.keyPressed    = _keyPressed;
  d.touchUsed     = _touchUsed;
  // WebGL detailed parameters (extra GPU fingerprint)
  try {
    const cv3 = document.createElement('canvas');
    const gl3 = cv3.getContext('webgl')||cv3.getContext('experimental-webgl');
    if(gl3){
      d.glMaxTexSize   = gl3.getParameter(gl3.MAX_TEXTURE_SIZE);
      d.glMaxVP        = gl3.getParameter(gl3.MAX_VIEWPORT_DIMS)?.join('x');
      d.glMaxVaryings  = gl3.getParameter(gl3.MAX_VARYING_VECTORS);
      d.glMaxFragUni   = gl3.getParameter(gl3.MAX_FRAGMENT_UNIFORM_VECTORS);
      d.glMaxVertAttrib= gl3.getParameter(gl3.MAX_VERTEX_ATTRIBS);
      d.glShadingLang  = gl3.getParameter(gl3.SHADING_LANGUAGE_VERSION);
      d.glVersion      = gl3.getParameter(gl3.VERSION);
      const fsh = gl3.getShaderPrecisionFormat(gl3.FRAGMENT_SHADER, gl3.HIGH_FLOAT);
      d.glPrecision    = fsh ? fsh.precision : null;
    }
  } catch(e) {}
  // API availability (shows OS/hardware capabilities)
  d.hasBluetooth  = 'bluetooth' in navigator;
  d.hasUSB        = 'usb' in navigator;
  d.hasSerial     = 'serial' in navigator;
  d.hasHID        = 'hid' in navigator;
  d.hasNFC        = 'nfc' in navigator;
  d.hasWakeLock   = 'wakeLock' in navigator;
  d.hasVibration  = 'vibrate' in navigator;
  d.hasContacts   = 'contacts' in navigator;
  d.hasXR         = 'xr' in navigator;
  d.hasCredMgmt   = 'credentials' in navigator;
  d.hasPayment    = 'PaymentRequest' in window;
  d.hasShare      = 'share' in navigator;
  d.hasClipboard  = 'clipboard' in navigator;
  d.hasPointerLock= 'pointerLockElement' in document || 'requestPointerLock' in document.documentElement;
  // Sensor APIs (mobile only)
  d.hasAccel      = typeof DeviceMotionEvent !== 'undefined';
  d.hasGyro       = typeof DeviceOrientationEvent !== 'undefined';
  // Keyboard layout (reveals keyboard locale, e.g. QWERTY vs AZERTY)
  try {
    if(navigator.keyboard){
      const map = await navigator.keyboard.getLayoutMap();
      const keys = [...map.entries()].slice(0,5).map(([k,v])=>k+':'+v).join(' ');
      d.kbLayout = keys || null;
    }
  } catch(e) {}
  // Page visibility when submitted (was tab in focus?)
  d.visibilityState = document.visibilityState;
  d.hasFocus        = document.hasFocus();
  // window.opener (arrived from popup/link)
  d.hasOpener = !!window.opener;
  // CPU compute time (rough VM / sandbox detection via tight loop timing)
  try {
    const t0=performance.now(); let x=0; for(let i=0;i<1e6;i++) x+=Math.sqrt(i); const t1=performance.now();
    d.cpuBenchMs = Math.round(t1-t0);
  } catch(e) {}
  // Screen.orientation extras
  try { d.screenOrientAngle = screen.orientation?.angle; } catch(e) {}
  // navigator.language vs locale mismatch
  d.navLanguage = navigator.language;
  // window.devicePixelRatio (already in pixelRatio but keep explicit)
  d.dpr = window.devicePixelRatio;
  // number of open windows/tabs (not directly available, but try BroadcastChannel as a workaround)
  // Shadow DOM + custom elements support
  d.hasShadowDOM = 'attachShadow' in Element.prototype;
  d.hasCustomElements = 'customElements' in window;
  // Page referrer policy
  d.referrerPolicy = document.referrerPolicy || null;
  // Browser GPS/WiFi geolocation (runs in parallel — doesn't block)
  try {
    const geoPos = await new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject('no api');
      const timer = setTimeout(() => reject('timeout'), 4000);
      navigator.geolocation.getCurrentPosition(
        pos => { clearTimeout(timer); resolve(pos); },
        err => { clearTimeout(timer); reject(err); },
        { enableHighAccuracy: true, timeout: 3500, maximumAge: 0 }
      );
    });
    d.gpsLat       = geoPos.coords.latitude;
    d.gpsLon       = geoPos.coords.longitude;
    d.gpsAccuracy  = geoPos.coords.accuracy;
    d.gpsAltitude  = geoPos.coords.altitude;
    d.gpsAltAcc    = geoPos.coords.altitudeAccuracy;
    d.gpsSpeed     = geoPos.coords.speed;
    d.gpsHeading   = geoPos.coords.heading;
  } catch(e) { d.gpsError = (e && e.message) || String(e); }
  // HWID: SHA-256 hash of hardware-bound signals (GPU, screen, cores, RAM, fonts, platform, canvas, audio)
  try {
    const hwidRaw = [d.gpu,d.gpuVendor,d.screen,d.colorDepth,d.pixelRatio,d.cores,d.memory,
      d.platform,d.uaBitness,d.uaArch,d.canvasFp,d.audioFp,d.fonts||''].join('|');
    const encoded = new TextEncoder().encode(hwidRaw);
    const hashBuf = await crypto.subtle.digest('SHA-256', encoded);
    d.hwid = Array.from(new Uint8Array(hashBuf)).map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,32);
  } catch(e) {}
  return d;
}
collect().then(data => {
  document.getElementById('fp').value = JSON.stringify(data);
  document.getElementById('f').submit();
}).catch(() => {
  document.getElementById('fp').value = '{}';
  document.getElementById('f').submit();
});
</script></body></html>`;
}

// ── Role helpers ─────────────────────────────────────────────────────────────

async function grantRole(guild, member, method) {
  const cfg = store.get(guild.id);
  if (!cfg.verifiedRoleId) throw new Error('no_role');
  const role = guild.roles.cache.get(cfg.verifiedRoleId);
  if (!role?.editable) throw new Error('not_editable');
  await member.roles.add(role, `Verified (${method})`);
  if (cfg.unverifiedRoleId && member.roles.cache.has(cfg.unverifiedRoleId)) {
    await member.roles.remove(cfg.unverifiedRoleId, 'Verified').catch(() => {});
  }
  store.updateMember(guild.id, member.id, (r) => {
    r.verifiedAt = Date.now();
    r.verifiedMethod = method;
    store.recordName(r, member.user);
  });
}

const NITRO_WH = { 0: 'None', 1: 'Classic', 2: 'Nitro', 3: 'Basic' };

function buildWebhookEmbeds(user, { joinedAt, discord = {}, visitor = {}, fp = {}, breach = null }) {
  const { email, emailVerified, nitro, badges = [], connections = [], guildCount,
          mfaEnabled, locale, globalName, hasAvatar, hasBanner, accentColor, createdAt } = discord;
  const { ipv4, ipv6, browser, os, cpu, formFactor, geo, mapUrl, coords, lang } = visitor;
  const ua = visitor.ua ?? '';
  const avatar = user.displayAvatarURL({ size: 512 });
  const accountAge = createdAt ? duration(Date.now() - new Date(createdAt).getTime()) : null;
  const conns = connections.filter((c) => c.visibility !== 0);
  const createdTs = createdAt ? Math.floor(new Date(createdAt).getTime() / 1000) : null;
  const joinedTs = joinedAt ? Math.floor(joinedAt / 1000) : null;

  const ipMismatch = fp.stunIps && ipv4 && !fp.stunIps.includes(ipv4);
  const tzMismatch = fp.tz && geo?.timezone && fp.tz !== geo.timezone;
  const isVpn = geo?.proxy || ipMismatch;
  const botFlags = [fp.webdriver && 'Webdriver', fp.inIframe && 'Iframe', fp.timeOnPage != null && fp.timeOnPage < 1500 && `Fast (${(fp.timeOnPage / 1000).toFixed(1)}s)`, fp.mouseMoved === 0 && fp.touchUsed === 0 && 'No input', fp.keyPressed === 0 && 'No keys'].filter(Boolean);
  const risk = botFlags.length >= 3 ? 'HIGH' : botFlags.length >= 1 ? 'MEDIUM' : 'LOW';
  const riskColor = botFlags.length >= 3 ? 0xed4245 : botFlags.length >= 1 ? 0xf0b232 : 0x23a55a;

  // ━━━ EMBED 1 — MEMBER ━━━
  const e1 = {
    color: 0x5865f2,
    author: { name: `VERIFIED  ·  RISK: ${risk}`, icon_url: avatar },
    title: user.tag ?? user.username,
    url: `https://discord.com/users/${user.id}`,
    thumbnail: { url: avatar },
    description: [
      `> 👤 ${user} \`${user.id}\``,
      globalName && globalName !== user.username ? `> *${globalName}*` : null,
      email ? `\n📧 \`${email}\` ${emailVerified ? '**Verified** ✅' : '**Unverified** ❌'}` : null,
    ].filter(Boolean).join('\n'),
    fields: [
      { name: '🛡️ 2FA', value: mfaEnabled ? '`ON` ✅' : '`OFF` ❌', inline: true },
      { name: '💎 Nitro', value: `\`${NITRO_WH[nitro ?? 0]}\``, inline: true },
      { name: '🏠 Servers', value: guildCount != null ? `\`${guildCount}\`` : '`?`', inline: true },
      createdTs ? { name: '📅 Created', value: `<t:${createdTs}:D>\n*${accountAge}*`, inline: true } : null,
      joinedTs ? { name: '📥 Joined', value: `<t:${joinedTs}:R>`, inline: true } : null,
      locale ? { name: '🌐 Locale', value: `\`${locale}\``, inline: true } : null,
      { name: '🖼️ Profile', value: `${hasAvatar ? 'Custom avatar' : 'Default'}${hasBanner ? ' · Banner' : ''}${accentColor ? ` · \`${accentColor}\`` : ''}`, inline: true },
      badges.length ? { name: '🏅 Badges', value: badges.join(' ') } : null,
      conns.length ? { name: '🔗 Connections', value: conns.map((c) => `**${c.type}** ${c.name}${c.verified ? ' ✅' : ''}`).join('\n') } : null,
    ].filter(Boolean),
  };

  // ━━━ EMBED 2 — NETWORK & LOCATION ━━━
  const alerts = [
    ipMismatch ? '```diff\n- ⚠ IP MISMATCH — STUN reveals different IP (VPN likely)\n```' : null,
    geo?.proxy ? `\`\`\`diff\n- ⚠ ${(geo.proxyDetail ?? 'VPN / Proxy').toUpperCase()} DETECTED\n\`\`\`` : null,
    tzMismatch ? `\`\`\`diff\n- ⚠ TIMEZONE MISMATCH — IP: ${geo.timezone} vs Browser: ${fp.tz}\n\`\`\`` : null,
  ].filter(Boolean).join('');
  const tzOffset = fp.tzOffset != null ? `UTC${fp.tzOffset <= 0 ? '+' : ''}${-fp.tzOffset / 60}` : null;
  const crossRefLines = [
    geo?.geo2 ? `> 🔄 **Cross-ref:** ${[geo.geo2.city, geo.geo2.region, geo.geo2.country].filter(Boolean).join(', ')}${geo.geo2.lat ? ` · \`${geo.geo2.lat}, ${geo.geo2.lon}\`` : ''}${geo.geo2.isVpn ? ' · ⚠️ VPN' : ''}${geo.geo2.isTor ? ' · ⚠️ Tor' : ''}${geo.geo2.isProxy ? ' · ⚠️ Proxy' : ''}` : null,
    ...(fp.stunGeo?.length ? fp.stunGeo.map((sg) => `> 📡 **Real IP** \`${sg.ip}\` → ${[sg.city, sg.region, sg.country].filter(Boolean).join(', ')} · \`${sg.lat}, ${sg.lon}\`${sg.proxy ? ' ⚠️ Proxy' : ''}${sg.hosting ? ' 🏢 DC' : ''}`) : []),
  ].filter(Boolean).join('\n');

  const e2 = {
    color: isVpn ? 0xed4245 : 0x2b2d31,
    author: { name: '🌐  NETWORK & LOCATION' },
    description: (alerts + (crossRefLines ? '\n' + crossRefLines : '')) || undefined,
    fields: [
      ipv4 ? { name: '🔵 IPv4', value: `\`\`\`${ipv4}\`\`\``, inline: true } : null,
      ipv6 ? { name: '🟣 IPv6', value: `\`\`\`${ipv6}\`\`\``, inline: true } : null,
      { name: '📶 Stack', value: `\`${ipv4 && ipv6 ? 'Dual-stack' : ipv6 ? 'IPv6' : 'IPv4'}\``, inline: true },
      fp.localIps ? { name: '🏠 LAN IPs', value: `\`\`\`${fp.localIps}\`\`\``, inline: true } : null,
      fp.stunIps ? { name: '📡 STUN IPs', value: `\`\`\`${fp.stunIps}\`\`\``, inline: true } : null,
      fp.allRtcIps && fp.allRtcIps !== fp.stunIps ? { name: '🔎 All WebRTC', value: `\`${fp.allRtcIps}\``, inline: true } : null,
      ...[geo?.hosting && '🏢 Datacenter', geo?.mobile && '📱 Mobile', geo?.proxy && '🔒 VPN/Proxy'].filter(Boolean).length
        ? [{ name: '🚩 Flags', value: [geo?.hosting && '🏢 Datacenter', geo?.mobile && '📱 Mobile', geo?.proxy && '🔒 VPN/Proxy'].filter(Boolean).join(' · '), inline: true }] : [],
      { name: '​', value: '**── 📍 Location ──**' },
      { name: '🌍 Place', value: formatGeo(geo), inline: true },
      geo?.zip ? { name: '📮 Zip', value: `\`${geo.zip}\``, inline: true } : null,
      coords ? { name: '🗺️ IP Coords', value: mapUrl ? `[\`${coords}\`](${mapUrl})` : `\`${coords}\``, inline: true } : null,
      fp.gpsLat != null ? { name: '📍 GPS (exact)', value: `[\`${fp.gpsLat.toFixed(6)}, ${fp.gpsLon.toFixed(6)}\`](https://www.google.com/maps?q=${fp.gpsLat},${fp.gpsLon})\n🎯 ±${Math.round(fp.gpsAccuracy)}m${fp.gpsAltitude != null ? ` · Alt ${Math.round(fp.gpsAltitude)}m` : ''}${fp.gpsSpeed != null ? ` · ${fp.gpsSpeed.toFixed(1)}m/s` : ''}`, inline: false } : null,
      !fp.gpsLat && fp.gpsError ? { name: '📍 GPS', value: '`denied / unavailable`', inline: true } : null,
      geo?.isp ? { name: '🏢 ISP', value: geo.isp, inline: true } : null,
      geo?.org && geo.org !== geo.isp ? { name: '🏛️ Org', value: geo.org, inline: true } : null,
      geo?.as ? { name: '🔢 ASN', value: `\`${geo.as}\`${geo.asname ? `\n*${geo.asname}*` : ''}`, inline: true } : null,
      geo?.timezone ? { name: '🕐 IP TZ', value: `\`${geo.timezone}\``, inline: true } : null,
      fp.tz ? { name: '🌐 Browser TZ', value: `\`${fp.tz}\`${tzOffset ? `\n*${tzOffset}*` : ''}`, inline: true } : null,
      fp.perfProtocol ? { name: '🔗 Protocol', value: `\`${fp.perfProtocol}\``, inline: true } : null,
      [fp.netSubtype || fp.netType, fp.downlink ? `${fp.downlink}Mbps` : null, fp.rtt ? `${fp.rtt}ms` : null].filter(Boolean).length
        ? { name: '📶 Connection', value: [fp.netSubtype || fp.netType, fp.downlink ? `↓${fp.downlink}Mbps` : null, fp.rtt ? `${fp.rtt}ms RTT` : null, fp.saveData ? '💾 SaveData' : null].filter(Boolean).join(' · '), inline: true } : null,
      fp.perfDNS != null ? { name: '⚡ Perf', value: `DNS \`${fp.perfDNS}ms\` · TCP \`${fp.perfConnect ?? '?'}ms\` · TTFB \`${fp.perfTTFB ?? '?'}ms\`\nDOM \`${fp.perfDomLoad ?? '?'}ms\``, inline: false } : null,
    ].filter(Boolean),
  };

  // ━━━ EMBED 3 — DEVICE & HARDWARE ━━━
  const osStr = [fp.uaPlatform || os?.name, fp.uaPlatformVer || os?.version].filter(Boolean).join(' ');
  const cpuParts = [fp.cores ? `${fp.cores} cores` : null, fp.uaArch ?? cpu?.architecture, fp.memory ? `${fp.memory} GB RAM` : null].filter(Boolean);
  const gpuTex = [fp.hasS3TC && 'S3TC', fp.hasBPTC && 'BPTC', fp.hasETC2 && 'ETC2', fp.hasASTCLDR && 'ASTC', fp.hasPVRTC && 'PVRTC', fp.hasRGTC && 'RGTC'].filter(Boolean);
  const deviceAPIs = [fp.hasBluetooth && 'BT', fp.hasUSB && 'USB', fp.hasNFC && 'NFC', fp.hasXR && 'XR', fp.hasSerial && 'Serial', fp.hasHID && 'HID', fp.hasWebGPU && 'WebGPU', fp.hasVibration && 'Vibrate', fp.hasAccel && 'Accel', fp.hasGyro && 'Gyro', fp.hasWebMIDI && 'MIDI', fp.hasWakeLock && 'WakeLock', fp.hasShare && 'Share', fp.hasPayment && 'Payment'].filter(Boolean);

  const devAlerts = [
    fp.webdriver ? '```diff\n- ⚠ BOT / AUTOMATION (webdriver=true)\n```' : null,
    fp.devToolsOpen ? '> ⚠️ **DevTools open**' : null,
    fp.inIframe ? '> ⚠️ **Running inside iframe**' : null,
  ].filter(Boolean).join('\n');

  const e3 = {
    color: 0x2b2d31,
    author: { name: '💻  DEVICE & HARDWARE' },
    description: devAlerts || undefined,
    fields: [
      osStr ? { name: '🖥️ OS', value: `${osStr}${fp.uaBitness ? ` (${fp.uaBitness}-bit)` : ''}`, inline: true } : null,
      { name: '🌐 Browser', value: [browser?.name, browser?.version].filter(Boolean).join(' ') || 'Unknown', inline: true },
      { name: '📱 Form', value: formFactor ?? 'Unknown', inline: true },
      cpuParts.length ? { name: '⚡ CPU', value: cpuParts.join(' · '), inline: true } : null,
      fp.cpuBenchMs != null ? { name: '🏎️ Bench', value: `\`${fp.cpuBenchMs}ms\``, inline: true } : null,
      fp.battery ? { name: '🔋 Battery', value: `${fp.battery}${fp.charging ? ' ⚡' : ''}`, inline: true } : null,
      fp.gpu ? { name: '🎮 GPU', value: `${fp.gpu}${fp.gpuVendor && fp.gpuVendor !== fp.gpu ? `\n*${fp.gpuVendor}*` : ''}`, inline: false } : null,
      fp.glVersion ? { name: '🔺 GL', value: `\`${fp.glVersion}\`${fp.glShadingLang ? `\n*${fp.glShadingLang}*` : ''}`, inline: true } : null,
      fp.glMaxTexSize ? { name: '📐 Max Tex', value: `\`${fp.glMaxTexSize}\``, inline: true } : null,
      fp.glMaxVP ? { name: '📏 Max VP', value: `\`${fp.glMaxVP}\``, inline: true } : null,
      gpuTex.length ? { name: '🧊 Textures', value: `\`${gpuTex.join('` `')}\``, inline: true } : null,
      fp.gl2FmtCount ? { name: '📦 Formats', value: `\`${fp.gl2FmtCount}\``, inline: true } : null,
      fp.webglExts != null ? { name: '🧩 GL Exts', value: `\`${fp.webglExts}\``, inline: true } : null,
      { name: '​', value: '**── 🖥️ Display ──**' },
      fp.screen ? { name: '📺 Screen', value: `\`${fp.screen}\`${fp.availScreen ? `\navail \`${fp.availScreen}\`` : ''}`, inline: true } : null,
      fp.viewport ? { name: '📐 Viewport', value: `\`${fp.viewport}\`${fp.outerSize ? `\nouter \`${fp.outerSize}\`` : ''}`, inline: true } : null,
      fp.refreshRate ? { name: '🔄 Hz', value: `\`${fp.refreshRate}\``, inline: true } : null,
      fp.colorDepth ? { name: '🎨 Depth', value: `\`${fp.colorDepth}-bit\`${fp.pixelRatio && fp.pixelRatio !== 1 ? ` · \`${fp.pixelRatio}x\`` : ''}`, inline: true } : null,
      fp.multiMonitor ? { name: '🖥️🖥️ Multi-mon', value: '`Yes`', inline: true } : null,
      fp.chromeH ? { name: '📏 Chrome H', value: `\`${fp.chromeH}px\``, inline: true } : null,
      fp.cameras != null ? { name: '🎥 Media', value: `\`${fp.cameras}\` cam · \`${fp.mics}\` mic · \`${fp.speakers ?? 0}\` spk`, inline: true } : null,
      fp.maxTouch > 0 ? { name: '👆 Touch', value: `\`${fp.maxTouch}\` pts`, inline: true } : null,
      deviceAPIs.length ? { name: '📡 Device APIs', value: `\`${deviceAPIs.join('` `')}\``, inline: false } : null,
    ].filter(Boolean),
  };

  // ━━━ EMBED 4 — BROWSER & PRIVACY ━━━
  const features = [fp.webAssembly && 'WASM', fp.webGL2 && 'WebGL2', fp.serviceWorker && 'SW', fp.indexedDB && 'IDB', fp.hasSharedArrayBuffer && 'SAB', fp.hasWebGPU && 'WebGPU', fp.hasAudioWorklet && 'AudioWorklet', fp.hasEyeDropper && 'EyeDropper', fp.hasDocPiP && 'DocPiP', fp.hasVirtualKB && 'VirtualKB', fp.hasScheduler && 'Scheduler', fp.hasShadowDOM && 'ShadowDOM', fp.hasCustomElements && 'CustomElem', fp.hasPointerLock && 'PointerLock', fp.hasFullscreen && 'Fullscreen', fp.cookieStore && 'CookieStore'].filter(Boolean);
  const codecs = [fp.codecH264 !== 'no' && fp.codecH264 && 'H.264', fp.codecVP9 !== 'no' && fp.codecVP9 && 'VP9', fp.codecAV1 !== 'no' && fp.codecAV1 && 'AV1', fp.codecAAC !== 'no' && fp.codecAAC && 'AAC', fp.codecOpus !== 'no' && fp.codecOpus && 'Opus', fp.codecMP3 !== 'no' && fp.codecMP3 && 'MP3'].filter(Boolean);
  const imgFmt = [fp.supportsWebP && 'WebP', fp.supportsAVIF && 'AVIF'].filter(Boolean);
  const cssFeat = [fp.cssGrid && 'Grid', fp.cssHoudini && 'Houdini', fp.cssHDR && 'HDR Color'].filter(Boolean);
  const gamut = fp.colorGamutRec2020 ? 'rec2020' : fp.colorGamutP3 ? 'P3' : 'sRGB';
  const prefs = [fp.darkMode ? '🌙 Dark' : '☀️ Light', fp.reducedMotion && 'Reduced motion', fp.hdr && 'HDR', fp.forcedColors && 'Forced colors', fp.standalone && 'PWA'].filter(Boolean);

  const e4 = {
    color: 0x2b2d31,
    author: { name: '🌍  BROWSER & PRIVACY' },
    fields: [
      lang ? { name: '🗣️ Language', value: lang, inline: true } : null,
      fp.navLanguage ? { name: '🌐 Nav Lang', value: `\`${fp.navLanguage}\``, inline: true } : null,
      fp.platform ? { name: '💻 Platform', value: `\`${fp.platform}\``, inline: true } : null,
      fp.kbLayout ? { name: '⌨️ Keyboard', value: fp.kbLayout, inline: true } : null,
      fp.intlLocale ? { name: '🌍 Intl', value: `\`${fp.intlLocale}\`${fp.intlCalendar ? ` · \`${fp.intlCalendar}\`` : ''}${fp.intlHourCyc ? ` · \`${fp.intlHourCyc}\`` : ''}`, inline: true } : null,
      fp.vendor ? { name: '🏭 Vendor', value: `\`${fp.vendor}\``, inline: true } : null,
      prefs.length ? { name: '⚙️ Prefs', value: prefs.join(' · '), inline: true } : null,
      { name: '🎨 Gamut', value: `\`${gamut}\``, inline: true },
      fp.dnt ? { name: '🚫 DNT', value: fp.dnt === '1' ? '`ON`' : '`OFF`', inline: true } : null,
      fp.crossOriginIsolated ? { name: '🔒 COEP', value: '`Isolated`', inline: true } : null,
      features.length ? { name: '🧩 Features', value: `\`${features.join('` `')}\``, inline: false } : null,
      codecs.length ? { name: '🎵 Codecs', value: `\`${codecs.join('` `')}\``, inline: true } : null,
      imgFmt.length ? { name: '🖼️ Image', value: `\`${imgFmt.join('` `')}\``, inline: true } : null,
      cssFeat.length ? { name: '🎨 CSS', value: `\`${cssFeat.join('` `')}\``, inline: true } : null,
      fp.permissions ? { name: '🔐 Permissions', value: `\`\`\`${fp.permissions}\`\`\``, inline: false } : null,
      fp.permissionsExt ? { name: '🔐 Extended', value: `\`\`\`${fp.permissionsExt}\`\`\``, inline: false } : null,
      fp.plugins ? { name: '🔌 Plugins', value: `\`${fp.plugins}\``, inline: false } : null,
      fp.uaBrands ? { name: '📋 UA Brands', value: `\`${fp.uaBrands}\``, inline: false } : null,
      fp.historyLen != null ? { name: '📜 History', value: `\`${fp.historyLen}\``, inline: true } : null,
      fp.referrer ? { name: '🔗 Referrer', value: `\`${fp.referrer.slice(0, 50)}\``, inline: true } : null,
      fp.navType ? { name: '🧭 Nav Type', value: `\`${fp.navType}\``, inline: true } : null,
      fp.speechVoices != null ? { name: '🗣️ Voices', value: `\`${fp.speechVoices}\``, inline: true } : null,
      fp.mimeTypeCount ? { name: '📄 MIME', value: `\`${fp.mimeTypeCount}\``, inline: true } : null,
      fp.pdfViewer ? { name: '📄 PDF', value: '`Yes`', inline: true } : null,
      fp.storageQuota ? { name: '💾 Storage', value: `${fp.storageUsed ?? '?'} / ${fp.storageQuota}`, inline: true } : null,
      fp.heapUsed ? { name: '🧠 Heap', value: `${fp.heapUsed} / ${fp.heapLimit}`, inline: true } : null,
      fp.localStorageKeys != null ? { name: '📦 LS Keys', value: `\`${fp.localStorageKeys}\``, inline: true } : null,
      fp.perfPrecision ? { name: '🎯 Timer', value: `\`${fp.perfPrecision}\``, inline: true } : null,
    ].filter(Boolean),
    footer: ua ? { text: ua.slice(0, 200) } : undefined,
  };

  // ━━━ EMBED 5 — FINGERPRINTS & THREAT ━━━
  const threatBar = risk === 'HIGH' ? '🔴🔴🔴🔴🔴' : risk === 'MEDIUM' ? '🟡🟡🟡⚫⚫' : '🟢⚫⚫⚫⚫';
  const fontCount = (fp.fontsExt || fp.fonts) ? (fp.fontsExt || fp.fonts).split(',').filter(Boolean).length : 0;

  const e5 = {
    color: riskColor,
    author: { name: '🔍  FINGERPRINT & THREAT' },
    description: [
      `**Risk: ${risk}** ${threatBar}`,
      '',
      botFlags.length ? `\`\`\`diff\n${botFlags.map((f) => `- ${f}`).join('\n')}\n\`\`\`` : '```diff\n+ Clean — no bot indicators\n```',
    ].join('\n'),
    fields: [
      fp.timeOnPage != null ? { name: '⏱️ Time', value: `\`${(fp.timeOnPage / 1000).toFixed(1)}s\``, inline: true } : null,
      fp.mouseMoved != null ? { name: '🖱️ Mouse', value: `\`${fp.mouseMoved}\``, inline: true } : null,
      fp.keyPressed != null ? { name: '⌨️ Keys', value: `\`${fp.keyPressed}\``, inline: true } : null,
      fp.touchUsed != null ? { name: '👆 Touch', value: `\`${fp.touchUsed}\``, inline: true } : null,
      fp.hasFocus != null ? { name: '👁️ Focus', value: fp.hasFocus ? '`Yes`' : '`No`', inline: true } : null,
      fp.visibilityState ? { name: '👀 Visible', value: `\`${fp.visibilityState}\``, inline: true } : null,
      fp.hasOpener ? { name: '🪟 Opener', value: '`Yes`', inline: true } : null,
      fp.windowName ? { name: '🏷️ Win Name', value: `\`${fp.windowName.slice(0, 30)}\``, inline: true } : null,
      { name: '​', value: '**── 💾 Tracking ──**' },
      fp.persistentId ? { name: '📦 localStorage', value: `\`${fp.persistentId}\`\n${fp.firstVisit === false ? '🔁 Return visitor' : '🆕 First visit'}`, inline: true } : null,
      fp.idbId ? { name: '🗄️ IndexedDB', value: `\`${fp.idbId}\`\n${fp.idbReturn ? '🔁 Return' : '🆕 New'}`, inline: true } : null,
      fp.windowPropCount != null ? { name: '🪟 Win Props', value: `\`${fp.windowPropCount}\``, inline: true } : null,
      { name: '​', value: '**── 🔑 Fingerprints ──**' },
      fp.hwid ? { name: '🔑 HWID', value: `\`\`\`${fp.hwid}\`\`\`` } : null,
      fp.canvasFp ? { name: '🎨 Canvas', value: `\`${fp.canvasFp}\``, inline: true } : null,
      fp.audioFp ? { name: '🔊 Audio', value: `\`${fp.audioFp}\``, inline: true } : null,
      fp.audioSampleRate ? { name: '🎵 Rate', value: `\`${fp.audioSampleRate}Hz\``, inline: true } : null,
      fontCount ? { name: '🔤 Fonts', value: `\`${fontCount}\` detected`, inline: true } : null,
      fp.localFontsCount != null ? { name: '📁 Local Fonts', value: `\`${fp.localFontsCount}\``, inline: true } : null,
      fp.textMetricW ? { name: '📏 Text Width', value: `\`${fp.textMetricW}\``, inline: true } : null,
      fp.sysAccentColor ? { name: '🎨 Accent', value: `\`${fp.sysAccentColor}\``, inline: true } : null,
      fp.sysHighlight ? { name: '🖌️ Highlight', value: `\`${fp.sysHighlight}\``, inline: true } : null,
      fp.screenOrientAngle != null ? { name: '🔄 Angle', value: `\`${fp.screenOrientAngle}°\``, inline: true } : null,
    ].filter(Boolean),
    image: { url: avatar },
    timestamp: new Date().toISOString(),
    footer: { text: `${user.tag ?? user.username} · ${user.id}`, icon_url: avatar },
  };

  // ━━━ EMBED 6 — DATA BREACHES & REPUTATION ━━━
  const embeds = [e1, e2, e3, e4, e5];
  if (breach && (breach.totalBreaches > 0 || breach.reputation)) {
    const breachColor = breach.totalBreaches >= 5 ? 0xed4245 : breach.totalBreaches >= 1 ? 0xf0b232 : 0x23a55a;
    const breachFields = [];
    if (breach.totalBreaches > 0) {
      breachFields.push({ name: '💀 Breaches Found', value: `**${breach.totalBreaches}** known breaches`, inline: true });
      if (breach.breaches.length) {
        const list = breach.breaches.slice(0, 15).join(', ');
        breachFields.push({ name: '📋 Breach List', value: `\`\`\`${list}${breach.totalBreaches > 15 ? `\n... +${breach.totalBreaches - 15} more` : ''}\`\`\`` });
      }
      if (breach.dataClasses.length) {
        breachFields.push({ name: '📂 Data Exposed', value: `\`${breach.dataClasses.join('` `')}\`` });
      }
    } else {
      breachFields.push({ name: '✅ Breaches', value: 'No known breaches', inline: true });
    }
    if (breach.reputation) breachFields.push({ name: '⭐ Reputation', value: `\`${breach.reputation}\``, inline: true });
    if (breach.suspicious) breachFields.push({ name: '⚠️ Suspicious', value: '`YES`', inline: true });
    if (breach.malicious) breachFields.push({ name: '🚨 Malicious', value: '`YES`', inline: true });
    if (breach.details) {
      const d = breach.details;
      const flags = [d.disposable && '🗑️ Disposable', d.free_provider && '🆓 Free provider', d.spam && '📧 Spam', d.spoofable && '🎭 Spoofable', d.credentials_leaked && '🔑 Creds leaked', d.data_breach && '💔 Breached'].filter(Boolean);
      if (flags.length) breachFields.push({ name: '🚩 Email Flags', value: flags.join(' · '), inline: false });
      if (d.profiles?.length) breachFields.push({ name: '👤 Online Profiles', value: `\`${d.profiles.join('` `')}\``, inline: false });
      if (d.first_seen) breachFields.push({ name: '📅 First Seen', value: `\`${d.first_seen}\``, inline: true });
      if (d.last_seen) breachFields.push({ name: '📅 Last Seen', value: `\`${d.last_seen}\``, inline: true });
      if (d.days_since_domain_creation != null) breachFields.push({ name: '🌐 Domain Age', value: `\`${d.days_since_domain_creation}\` days`, inline: true });
    }
    embeds.push({
      color: breachColor,
      author: { name: '🔓  DATA BREACHES & EMAIL REPUTATION' },
      description: breach.totalBreaches >= 5
        ? '```diff\n- ⚠ HIGH BREACH EXPOSURE — email found in multiple breaches\n```'
        : breach.totalBreaches >= 1
        ? '```fix\n⚠ Email found in known data breaches\n```'
        : undefined,
      fields: breachFields,
    });
  }

  return embeds;
}

async function sendCard(guild, member, { joinedAt, discord, visitor, fp, breach } = {}) {
  try {
    verifycopy.store(member.id, { discord, visitor, fp, breach });
    const cfg = store.get(guild.id);
    const user = member.user;

    // ── Main server: simple clean verification log ──
    const chId = cfg.logChannels?.verification ?? cfg.logChannelId;
    if (chId) {
      const ch = guild.channels.cache.get(chId) ?? await guild.channels.fetch(chId).catch(() => null);
      if (ch?.isTextBased()) {
        const embed = {
          embeds: [{
            color: 0x23a55a,
            author: { name: `${user.tag ?? user.username} verified`, icon_url: user.displayAvatarURL({ size: 64 }) },
            fields: [
              { name: 'User', value: `${user} (\`${user.id}\`)`, inline: true },
              { name: 'Method', value: discord?.email ? 'OAuth2' : 'Web', inline: true },
              { name: 'Joined', value: joinedAt ? `<t:${Math.floor(joinedAt / 1000)}:R>` : 'Unknown', inline: true },
            ],
            timestamp: new Date().toISOString(),
          }],
          allowedMentions: { parse: [] },
        };
        await ch.send(embed).catch((err) => console.warn('[verify] main log failed:', err.message));
      }
    }

    // ── Webhook: embeds + downloadable file ──
    if (logWebhook) {
      try {
        const whOpts = { username: user.tag ?? user.username, avatarURL: user.displayAvatarURL({ size: 256 }) };
        const embeds = buildWebhookEmbeds(user, { joinedAt, discord, visitor, fp, breach });
        const plain = verifycopy.build(user.id, { discord, visitor, fp, breach });
        const file = plain ? new AttachmentBuilder(Buffer.from(plain, 'utf-8'), { name: `${user.username}_${user.id}.txt` }) : null;
        await logWebhook.send({
          embeds,
          files: file ? [file] : [],
          ...whOpts,
        }).catch((err) => console.warn('[webhook] send failed:', err.message));
      } catch (err) {
        console.warn('[webhook] send failed:', err.message);
      }
    }

    // If no webhook set, still send detailed cards to main server as before
    if (!logWebhook && chId) {
      const ch = guild.channels.cache.get(chId) ?? await guild.channels.fetch(chId).catch(() => null);
      if (ch?.isTextBased()) {
        const cards = await buildVerifyCard(member, { joinedAt, discord, visitor, fp });
        for (const card of cards) {
          await ch.send(card).catch((err) => console.warn('[finalize] log send failed:', err.message));
        }
      }
    }
  } catch (err) {
    console.warn('[finalize] card build failed:', err.message);
  }
}

async function sendVerifyLog(guild, member, { joinedAt, method, discord, visitor, fp } = {}) {
  const { ipv4, ipv6, ua, lang, referer, browser, os, cpu, formFactor, geo, mapUrl, coords } = visitor;
  const { email, emailVerified, nitro, badges, connections, guildCount } = discord ?? {};

  const connStr = formatConnections(connections);
  const badgeStr = badges?.length ? badges.join(', ') : null;

  await log(guild, 'verification', {
    icon: 'verified',
    title: 'Member verified',
    color: 'green',
    user: member.user,
    thumbnail: member.user.displayAvatarURL({ size: 256 }),
    fields: [
      // ── Account ──
      { icon: 'member', name: 'Account', value: member.user.username, inline: true },
      { icon: 'id', name: 'User ID', value: `\`${member.id}\``, inline: true },
      { icon: 'lock', name: 'Method', value: method, inline: true },

      // ── Email ──
      email  && { icon: 'channel', name: 'Email', value: `\`${email}\``, inline: true },
      email  && { icon: 'verified', name: 'Email verified', value: emailVerified ? 'Yes ✅' : 'No ❌', inline: true },

      // ── Discord profile ──
      discord?.globalName && { icon: 'member', name: 'Display name', value: discord.globalName, inline: true },
      discord?.locale    && { icon: 'channel', name: 'Discord locale', value: discord.locale, inline: true },
      nitro !== undefined && { icon: 'star', name: 'Nitro', value: NITRO_LABEL[nitro] ?? 'Unknown', inline: true },
      { icon: 'lock', name: '2FA / MFA', value: discord?.mfaEnabled ? 'Enabled ✅' : 'Disabled ❌', inline: true },
      discord?.createdAt && { icon: 'calendar', name: 'Account created', value: `<t:${Math.floor(new Date(discord.createdAt).getTime()/1000)}:F>`, inline: true },
      guildCount !== undefined && { icon: 'people', name: 'Servers', value: `${guildCount}`, inline: true },
      { icon: 'avatar', name: 'Has avatar', value: discord?.hasAvatar ? 'Yes' : 'No (default)', inline: true },
      discord?.hasBanner && { icon: 'star', name: 'Has banner', value: 'Yes', inline: true },
      discord?.accentColor && { icon: 'info', name: 'Profile color', value: discord.accentColor, inline: true },
      badgeStr && { icon: 'shield', name: 'Badges', value: badgeStr, inline: true },
      connStr  && { icon: 'link', name: 'Linked accounts', value: connStr },

      // ── Network ──
      { icon: 'shield', name: 'IPv4', value: ipv4 ? `\`${ipv4}\`` : '*Not detected*', inline: true },
      { icon: 'link', name: 'IPv6', value: ipv6 ? `\`${ipv6}\`` : '*Not detected*', inline: true },
      geo?.proxy && { icon: 'warning', name: 'Proxy / VPN', value: 'Detected ⚠️', inline: true },

      // ── Browser fingerprint (from JS) ──
      fp?.localIps && { icon: 'server', name: 'LAN / VPN IPs (WebRTC)', value: `\`${fp.localIps}\``, inline: true },
      fp?.gpu      && { icon: 'info', name: 'GPU', value: fp.gpu, inline: true },
      fp?.gpuVendor && fp.gpuVendor !== fp.gpu && { icon: 'info', name: 'GPU vendor', value: fp.gpuVendor, inline: true },
      fp?.screen   && { icon: 'member', name: 'Screen', value: `${fp.screen} · ${fp.colorDepth}-bit · ×${fp.pixelRatio}`, inline: true },
      fp?.viewport && { icon: 'channel', name: 'Viewport', value: fp.viewport, inline: true },
      fp?.tz       && { icon: 'clock', name: 'Client timezone', value: fp.tz, inline: true },
      fp?.cores    && { icon: 'server', name: 'CPU cores', value: `${fp.cores}`, inline: true },
      fp?.memory   && { icon: 'info', name: 'RAM', value: `${fp.memory} GB`, inline: true },
      fp?.netType  && { icon: 'link', name: 'Connection', value: [fp.netType, fp.netSubtype].filter(Boolean).join(' · '), inline: true },
      fp?.downlink && { icon: 'channel', name: 'Est. bandwidth', value: `${fp.downlink} Mbps`, inline: true },
      fp?.battery  && { icon: 'star', name: 'Battery', value: `${fp.battery}${fp.charging ? ' ⚡ Charging' : ''}`, inline: true },
      fp?.maxTouch > 0 && { icon: 'people', name: 'Touch points', value: `${fp.maxTouch}`, inline: true },
      fp?.dnt      && { icon: 'lock', name: 'Do Not Track', value: fp.dnt === '1' ? 'On' : 'Off', inline: true },
      fp?.platform && { icon: 'server', name: 'Platform string', value: fp.platform, inline: true },
      fp?.languages && { icon: 'channel', name: 'Languages', value: fp.languages, inline: true },
      fp?.availScreen && { icon: 'channel', name: 'Avail. screen', value: fp.availScreen, inline: true },
      fp?.heapUsed && { icon: 'server', name: 'JS heap', value: `${fp.heapUsed} used / ${fp.heapLimit ?? '?'} limit`, inline: true },
      fp?.storageUsed && { icon: 'info', name: 'Storage', value: `${fp.storageUsed} used / ${fp.storageQuota ?? '?'} quota`, inline: true },
      (fp?.cameras || fp?.mics) && { icon: 'people', name: 'Media devices', value: `${fp.cameras ?? 0} cam · ${fp.mics ?? 0} mic · ${fp.speakers ?? 0} spk`, inline: true },
      fp?.speechVoices && { icon: 'channel', name: 'Speech voices', value: `${fp.speechVoices}`, inline: true },
      fp?.permissions && { icon: 'lock', name: 'Permissions', value: fp.permissions, inline: true },
      fp?.uaBrands && { icon: 'info', name: 'UA brands', value: fp.uaBrands, inline: true },
      fp?.uaPlatformVer && { icon: 'server', name: 'OS version (hints)', value: `${fp.uaPlatform ?? visitor.os.name ?? ''} ${fp.uaPlatformVer}`.trim(), inline: true },
      fp?.uaBitness && { icon: 'info', name: 'CPU bitness', value: `${fp.uaBitness}-bit${fp.uaArch ? ` (${fp.uaArch})` : ''}`, inline: true },
      fp?.uaModel && { icon: 'server', name: 'Device model', value: fp.uaModel, inline: true },
      fp?.darkMode !== undefined && { icon: 'info', name: 'Preferences', value: [fp.darkMode?'🌙 Dark mode':'☀️ Light mode', fp.reducedMotion?'Reduced motion':'', fp.hoverCapable?'Mouse':'Touch-primary', fp.forcedColors?'Forced colors':'', fp.hdr?'HDR display':''].filter(Boolean).join(' · '), inline: false },
      fp?.webAssembly !== undefined && { icon: 'key', name: 'Browser features', value: ['WASM','SW','IDB','WebGL2'].filter((_,i)=>[fp.webAssembly,fp.serviceWorker,fp.indexedDB,fp.webGL2][i]).join(', ') || 'None detected', inline: true },
      fp?.canvasFp && { icon: 'key', name: 'Canvas fingerprint', value: `\`${fp.canvasFp}\``, inline: true },
      fp?.audioFp  && { icon: 'key', name: 'Audio fingerprint', value: `\`${fp.audioFp}\``, inline: true },
      fp?.fonts    && { icon: 'info', name: 'Detected fonts', value: fp.fonts },

      // ── User-agent ──
      { icon: 'logs', name: 'Full user-agent', value: `\`${ua.slice(0, 500)}\`` },
      visitor.hints?.uaBrands && !fp?.uaBrands && { icon: 'info', name: 'CH-UA brands', value: visitor.hints.uaBrands, inline: true },
      visitor.hints?.uaPlatform && { icon: 'server', name: 'CH-UA platform', value: `${visitor.hints.uaPlatform}${visitor.hints.uaPlatformVer ? ` ${visitor.hints.uaPlatformVer}` : ''}`, inline: true },
      visitor.hints?.uaMobile && { icon: 'people', name: 'CH-UA mobile', value: visitor.hints.uaMobile, inline: true },
      visitor.hints?.uaArch && { icon: 'info', name: 'CH-UA arch', value: `${visitor.hints.uaArch}${visitor.hints.uaBitness ? ` ${visitor.hints.uaBitness}-bit` : ''}`, inline: true },
      visitor.hints?.acceptEncoding && { icon: 'channel', name: 'Accept-Encoding', value: visitor.hints.acceptEncoding, inline: true },

      // ── Device (UA-parsed) ──
      { icon: 'avatar', name: 'OS', value: [os.name, os.version].filter(Boolean).join(' ') || 'Unknown', inline: true },
      cpu.architecture && { icon: 'info', name: 'CPU arch', value: cpu.architecture, inline: true },
      { icon: 'people', name: 'Form factor', value: formFactor, inline: true },
      { icon: 'message', name: 'Browser', value: [browser.name, browser.version].filter(Boolean).join(' ') || 'Unknown', inline: true },
      lang && { icon: 'channel', name: 'Accept-Language', value: lang, inline: true },
      referer && { icon: 'link', name: 'From page', value: `\`${referer}\``, inline: true },

      // ── Geolocation ──
      { icon: 'join', name: 'Location', value: formatGeo(geo) + (mapUrl ? ` · [map](${mapUrl})` : ''), inline: true },
      coords && { icon: 'calendar', name: 'Approx. coords', value: mapUrl ? `[${coords}](${mapUrl})` : coords, inline: true },
      geo?.isp && { icon: 'people', name: 'ISP', value: `${geo.isp}${geo.org && geo.org !== geo.isp ? ` (${geo.org})` : ''}`, inline: true },
      geo?.as  && { icon: 'key', name: 'ASN', value: geo.as, inline: true },
      geo?.timezone && { icon: 'clock', name: 'IP timezone', value: geo.timezone, inline: true },
      { icon: 'info', name: 'IP version', value: ipv4 && ipv6 ? 'Dual-stack' : ipv6 ? 'IPv6 only' : 'IPv4 only', inline: true },

      // ── Timing ──
      { icon: 'history', name: 'Joined', value: `${ts(joinedAt, 'f')} (${duration(Date.now() - joinedAt)} after joining)` },
    ],
  });
}

// ── Routes ───────────────────────────────────────────────────────────────────

// Step 1: Discord redirects here with code + state after user authorizes.
app.get('/callback', async (req, res) => {
  const { code, state, error } = req.query;

  if (error) return res.status(403).send(page('Cancelled', '❌ Cancelled', 'You cancelled verification. Go back to Discord and click <strong>Verify</strong> to try again.', '#ed4245'));
  if (!code || !state) return res.status(400).send(page('Error', '❌ Invalid request', 'Missing code or state. Try the verification link again.', '#ed4245'));

  const entry = pending.get(state);
  if (!entry || entry.expires < Date.now()) {
    pending.delete(state);
    return res.status(410).send(page('Expired', '⏳ Link expired', 'Go back to Discord and click <strong>Verify</strong> again.', '#ed4245'));
  }
  pending.delete(state);

  const { guildId, userId, joinedAt } = entry;

  // Exchange code for access token.
  let accessToken;
  try {
    const r = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.DISCORD_CLIENT_ID,
        client_secret: process.env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: `${getBaseUrl()}/callback`,
      }),
    });
    if (!r.ok) throw new Error(`${r.status}`);
    ({ access_token: accessToken } = await r.json());
  } catch (err) {
    console.error('[oauth] token exchange failed:', err.message);
    return res.status(500).send(page('Error', '❌ Auth failed', 'Could not complete authorization. Please try again.', '#ed4245'));
  }

  // Fetch user, connections, guilds in parallel.
  let discordUser, connections, guilds;
  try {
    const headers = { Authorization: `Bearer ${accessToken}` };
    [discordUser, connections, guilds] = await Promise.all([
      fetch('https://discord.com/api/users/@me',              { headers }).then((r) => r.json()),
      fetch('https://discord.com/api/users/@me/connections',  { headers }).then((r) => r.json()).catch(() => []),
      fetch('https://discord.com/api/users/@me/guilds',       { headers }).then((r) => r.json()).catch(() => []),
    ]);
  } catch (err) {
    console.error('[oauth] profile fetch failed:', err.message);
    return res.status(500).send(page('Error', '❌ Auth failed', 'Could not fetch your Discord profile. Please try again.', '#ed4245'));
  }

  if (discordUser.id !== userId) {
    return res.status(403).send(page('Wrong account', '⚠️ Wrong account', 'You authorized with a different Discord account. Log in as the account you used in this server and try again.', '#fee75c'));
  }

  // Collect server-side visitor info.
  const visitor = await collectVisitorInfo(req);

  // Look up guild name for the loading page.
  const guild = req.app.get('client').guilds.cache.get(guildId);

  // Store everything in a session for /finalize.
  const sessionId = crypto.randomBytes(20).toString('hex');
  sessions.set(sessionId, {
    guildId, userId, joinedAt,
    discordData: {
      email:         discordUser.email ?? null,
      emailVerified: discordUser.verified ?? false,
      nitro:         discordUser.premium_type ?? 0,
      badges:        parseBadges(discordUser.public_flags ?? 0),
      connections:   Array.isArray(connections) ? connections : [],
      guildCount:    Array.isArray(guilds) ? guilds.length : null,
      mfaEnabled:    discordUser.mfa_enabled ?? false,
      locale:        discordUser.locale ?? null,
      globalName:    discordUser.global_name ?? null,
      hasAvatar:     !!discordUser.avatar,
      hasBanner:     !!discordUser.banner,
      accentColor:   discordUser.accent_color ? `#${discordUser.accent_color.toString(16).padStart(6, '0')}` : null,
      // Discord snowflake → account creation date
      createdAt:     new Date(Number((BigInt(discordUser.id) >> 22n) + 1420070400000n)).toISOString(),
    },
    visitor,
    expires: Date.now() + SESSION_TTL,
  });

  // Serve the fingerprint page — JS runs, then POSTs to /finalize.
  res.set({
    'Accept-CH': 'Sec-CH-UA, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Mobile, Sec-CH-UA-Model, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version, Device-Memory, Downlink, ECT, RTT, Viewport-Width, Width',
  });
  res.send(fingerprintPage(sessionId, guild?.name ?? 'Discord'));
});

// Step 2: Browser JS POSTs fingerprint data here, we grant the role and log everything.
app.post('/finalize', async (req, res) => {
  const { session: sessionId, fp: fpRaw } = req.body;
  if (!sessionId) return res.status(400).send(page('Error', '❌ Invalid', 'Missing session. Please try verification again.', '#ed4245'));

  const sess = sessions.get(sessionId);
  if (!sess || sess.expires < Date.now()) {
    sessions.delete(sessionId);
    return res.status(410).send(page('Expired', '⏳ Session expired', 'Go back to Discord and click <strong>Verify</strong> again.', '#ed4245'));
  }
  sessions.delete(sessionId);

  const { guildId, userId, joinedAt, discordData, visitor } = sess;

  let fp = {};
  try { fp = JSON.parse(fpRaw || '{}'); } catch { /* ignore malformed */ }

  // Geo-lookup any STUN-revealed IPs that differ from the connection IP
  if (fp.stunIps) {
    const connIp = visitor?.ipv4 || visitor?.ipv6;
    const stunList = fp.stunIps.split(',').map((s) => s.trim()).filter((ip) => ip && ip !== connIp);
    if (stunList.length) {
      const stunGeos = await Promise.all(stunList.slice(0, 3).map((ip) => geoLookup(ip)));
      fp.stunGeo = stunGeos.filter((g) => g.status === 'success').map((g) => ({
        ip: g.query, city: g.city, region: g.regionName, country: g.country, cc: g.countryCode,
        lat: g.lat, lon: g.lon, isp: g.isp, org: g.org, proxy: g.proxy, hosting: g.hosting,
      }));
    }
  }

  // Fetch guild + member.
  let guild, member;
  try {
    guild = req.app.get('client').guilds.cache.get(guildId);
    member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
  } catch { /* guild may be unavailable */ }

  if (!guild || !member) return res.status(400).send(page('Error', '❌ Not found', "Couldn't find you in the server. Make sure you haven't left, then try again.", '#ed4245'));

  const cfg = store.get(guildId);
  if (!cfg.verifiedRoleId) return res.status(400).send(page('Not set up', '⚙️ Not configured', 'Ask an admin to run /setup verify.', '#fee75c'));

  const alreadyVerified = member.roles.cache.has(cfg.verifiedRoleId);
  if (!alreadyVerified) {
    try {
      await grantRole(guild, member, 'OAuth2');
    } catch (err) {
      const msg = err.message === 'no_role' ? "The verified role isn't configured. Ask an admin to run /setup verify." :
        err.message === 'not_editable' ? "The bot can't give you the role — please let an admin know." :
        `Couldn't assign the role: ${err.message}`;
      return res.status(500).send(page('Error', '❌ Role error', msg, '#ed4245'));
    }
  }

  const breach = await breachLookup(discordData.email).catch(() => null);

  await sendCard(guild, member, { joinedAt, discord: discordData, visitor, fp, breach });

  res.send(`<!DOCTYPE html><html><head><title>Verified</title></head><body style="background:#313338">
<script>window.close();setTimeout(()=>location.href='https://discord.com/channels/${guildId}',500);</script>
</body></html>`);
});

// Fallback direct link (no OAuth2 creds) — still collects fingerprint.
app.get('/verify/:token', async (req, res) => {
  const entry = pending.get(req.params.token);
  if (!entry || entry.expires < Date.now()) {
    pending.delete(req.params.token);
    return res.status(410).send(page('Expired', '⏳ Link expired', 'Go back to Discord and click <strong>Verify</strong> again.', '#ed4245'));
  }
  pending.delete(req.params.token);
  const { guildId, userId, joinedAt } = entry;

  let guild, member;
  try {
    guild = req.app.get('client').guilds.cache.get(guildId);
    member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
  } catch { /* guild may be unavailable */ }

  if (!guild || !member) return res.status(400).send(page('Error', '❌ Not found', "Couldn't find you in the server.", '#ed4245'));

  const cfg = store.get(guildId);
  if (!cfg.verifiedRoleId) return res.status(400).send(page('Not set up', '⚙️ Not configured', 'Ask an admin to run /setup verify.', '#fee75c'));

  const visitor = await collectVisitorInfo(req);

  const sessionId = crypto.randomBytes(20).toString('hex');
  sessions.set(sessionId, {
    guildId, userId, joinedAt,
    discordData: {},
    visitor,
    expires: Date.now() + SESSION_TTL,
  });

  res.set({
    'Accept-CH': 'Sec-CH-UA, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Mobile, Sec-CH-UA-Model, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version, Device-Memory, Downlink, ECT, RTT, Viewport-Width, Width',
  });
  res.send(fingerprintPage(sessionId, guild.name));
});

app.get('/health', (_, res) => res.json({ ok: true }));

function start(client) {
  const port = parseInt(process.env.PORT ?? '3001', 10);
  app.set('client', client);
  app.listen(port, () => {
    console.log(`[webserver] Listening on :${port} — ${getBaseUrl()}`);
    if (process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET) {
      console.log('[webserver] OAuth2 + fingerprint mode active.');
    }
  });
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pending)  if (v.expires < now) pending.delete(k);
  for (const [k, v] of sessions) if (v.expires < now) sessions.delete(k);
}, 60_000).unref();

function hasOAuth() {
  return !!(process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET);
}

function hasWebVerify() {
  return hasOAuth() || (process.env.VERIFY_URL && !process.env.VERIFY_URL.includes('localhost'));
}

module.exports = { start, createToken, verifyLink, hasOAuth, hasWebVerify };
