const { MessageFlags } = require('discord.js');

const NITRO_LABEL = { 0: 'None', 1: 'Nitro Classic', 2: 'Nitro', 3: 'Nitro Basic' };

const cache = new Map();
const TTL = 24 * 60 * 60_000;

function store(userId, data) {
  cache.set(userId, { ...data, storedAt: Date.now() });
}

function wLine(key, val) {
  return `${key.padEnd(24)} ${val}`;
}

function formatConnections(connections) {
  if (!connections?.length) return null;
  return connections
    .filter((c) => c.visibility !== 0)
    .map((c) => `${c.type}: ${c.name}${c.verified ? ' (verified)' : ''}`)
    .join(', ') || null;
}

function formatGeo(geo) {
  if (!geo || geo.status === 'private') return 'Private / local';
  if (geo.status !== 'success') return 'Unknown';
  return [geo.city, geo.regionName !== geo.city ? geo.regionName : null, geo.country]
    .filter(Boolean).join(', ');
}

function line(key, val) {
  if (val == null || val === '' || val === false) return null;
  return `${key.padEnd(18)} ${val}`;
}

function build(userId, data) {
  const { discord = {}, visitor = {}, fp = {}, breach = null } = data;
  const { email, emailVerified, nitro, badges = [], connections = [], guildCount,
          mfaEnabled, locale, globalName, hasAvatar, hasBanner, accentColor, createdAt } = discord;
  const { ipv4, ipv6, browser, os, cpu, formFactor, geo, lang, mapUrl, coords } = visitor;
  const ua = visitor.ua ?? '';
  const L = [];
  const w = wLine;

  L.push('╔══════════════════════════════════════════════════════════╗');
  L.push('║           VERIFICATION LOG — 048 SERVER MANAGER         ║');
  L.push('║           Generated: ' + new Date().toUTCString().padEnd(37) + '║');
  L.push('╚══════════════════════════════════════════════════════════╝');

  // ── Identity ──
  L.push('');
  L.push('━━━ MEMBER IDENTITY ━━━');
  L.push(w('User ID', userId));
  if (globalName) L.push(w('Display Name', globalName));
  if (email) L.push(w('Email', `${email} (${emailVerified ? 'verified' : 'unverified'})`));
  L.push(w('2FA/MFA', mfaEnabled ? 'ENABLED' : 'DISABLED'));
  L.push(w('Nitro', NITRO_LABEL[nitro ?? 0]));
  if (locale) L.push(w('Locale', locale));
  if (createdAt) L.push(w('Account Created', new Date(createdAt).toUTCString()));
  if (guildCount != null) L.push(w('Mutual Servers', `${guildCount}`));
  if (hasAvatar != null) L.push(w('Avatar', hasAvatar ? 'Custom' : 'Default'));
  if (hasBanner) L.push(w('Banner', 'Yes'));
  if (accentColor) L.push(w('Accent Color', accentColor));
  if (badges.length) L.push(w('Badges', badges.join(', ')));
  const connStr = formatConnections(connections);
  if (connStr) L.push(w('Linked Accounts', connStr));

  // ── Network ──
  L.push('');
  L.push('━━━ NETWORK ━━━');
  if (ipv4) L.push(w('IPv4', ipv4));
  if (ipv6) L.push(w('IPv6', ipv6));
  L.push(w('Stack', ipv4 && ipv6 ? 'Dual-stack' : ipv6 ? 'IPv6 only' : 'IPv4 only'));
  if (fp.localIps) L.push(w('WebRTC LAN IPs', fp.localIps));
  if (fp.stunIps) L.push(w('STUN IPs', fp.stunIps));
  if (fp.allRtcIps && fp.allRtcIps !== fp.stunIps) L.push(w('All WebRTC IPs', fp.allRtcIps));
  if (fp.stunIps && ipv4 && !fp.stunIps.includes(ipv4)) L.push(w('!! IP MISMATCH', 'STUN IP differs from connection (VPN likely)'));
  if (geo?.proxy) L.push(w('!! VPN/Proxy', geo.proxyDetail ?? 'DETECTED'));
  if (geo?.hosting) L.push(w('Hosting/DC IP', 'Yes (datacenter / cloud)'));
  if (geo?.mobile) L.push(w('Mobile IP', 'Yes (carrier network)'));
  if (geo?.isp) L.push(w('ISP', geo.isp));
  if (geo?.org && geo.org !== geo.isp) L.push(w('Org', geo.org));
  if (geo?.as) L.push(w('ASN', `${geo.as}${geo.asname ? ` (${geo.asname})` : ''}`));
  if (fp.perfProtocol) L.push(w('Protocol', fp.perfProtocol));
  const netStr = [fp.netSubtype || fp.netType, fp.downlink ? `${fp.downlink} Mbps` : null, fp.rtt ? `${fp.rtt}ms RTT` : null, fp.saveData ? 'Save-Data ON' : null].filter(Boolean).join(' / ');
  if (netStr) L.push(w('Connection', netStr));
  if (fp.perfDNS != null) L.push(w('Perf DNS', `${fp.perfDNS}ms`));
  if (fp.perfConnect != null) L.push(w('Perf TCP', `${fp.perfConnect}ms`));
  if (fp.perfTTFB != null) L.push(w('Perf TTFB', `${fp.perfTTFB}ms`));
  if (fp.perfDomLoad != null) L.push(w('Perf DOM Load', `${fp.perfDomLoad}ms`));

  // ── Location ──
  L.push('');
  L.push('━━━ LOCATION ━━━');
  L.push(w('Place', formatGeo(geo)));
  if (geo?.zip) L.push(w('Zip / Postal', geo.zip));
  if (coords) L.push(w('Coords', coords));
  if (mapUrl) L.push(w('IP Map Link', mapUrl));
  if (fp.gpsLat != null) {
    L.push(w('GPS Latitude', `${fp.gpsLat}`));
    L.push(w('GPS Longitude', `${fp.gpsLon}`));
    L.push(w('GPS Accuracy', `±${Math.round(fp.gpsAccuracy)}m`));
    if (fp.gpsAltitude != null) L.push(w('GPS Altitude', `${Math.round(fp.gpsAltitude)}m`));
    if (fp.gpsSpeed != null) L.push(w('GPS Speed', `${fp.gpsSpeed.toFixed(1)} m/s`));
    if (fp.gpsHeading != null) L.push(w('GPS Heading', `${Math.round(fp.gpsHeading)}°`));
    L.push(w('GPS Map Link', `https://www.google.com/maps?q=${fp.gpsLat},${fp.gpsLon}`));
  } else if (fp.gpsError) {
    L.push(w('GPS', `Denied / unavailable (${fp.gpsError})`));
  }
  if (geo?.timezone) L.push(w('IP Timezone', geo.timezone));
  if (fp.tz) L.push(w('Browser TZ', fp.tz));
  if (fp.tzOffset != null) L.push(w('TZ Offset', `UTC${fp.tzOffset <= 0 ? '+' : ''}${-fp.tzOffset / 60}`));
  if (fp.tz && geo?.timezone && fp.tz !== geo.timezone) L.push(w('!! TZ MISMATCH', `IP: ${geo.timezone} vs Browser: ${fp.tz}`));
  if (geo?.geo2) {
    const g2 = geo.geo2;
    L.push('  --- Cross-Reference (ipwho.is) ---');
    const g2loc = [g2.city, g2.region, g2.country].filter(Boolean).join(', ');
    if (g2loc) L.push(w('  Geo2 Place', g2loc));
    if (g2.lat && g2.lon) L.push(w('  Geo2 Coords', `${g2.lat}, ${g2.lon}`));
    if (g2.isp) L.push(w('  Geo2 ISP', g2.isp));
    if (g2.asn) L.push(w('  Geo2 ASN', g2.asn));
    if (g2.isVpn) L.push(w('  !! Geo2 VPN', 'DETECTED'));
    if (g2.isTor) L.push(w('  !! Geo2 Tor', 'DETECTED'));
    if (g2.isProxy) L.push(w('  !! Geo2 Proxy', 'DETECTED'));
  }
  if (fp.stunGeo?.length) {
    L.push('  --- STUN Real IPs (geo) ---');
    for (const sg of fp.stunGeo) {
      L.push(w('  Real IP', `${sg.ip} -> ${[sg.city, sg.region, sg.country].filter(Boolean).join(', ')}`));
      if (sg.lat && sg.lon) L.push(w('  Real IP Coords', `${sg.lat}, ${sg.lon}`));
      if (sg.isp) L.push(w('  Real IP ISP', sg.isp));
      if (sg.proxy) L.push(w('  !! Real IP Proxy', 'DETECTED'));
      if (sg.hosting) L.push(w('  Real IP Hosting', 'Datacenter'));
    }
  }

  // ── Device & Hardware ──
  L.push('');
  L.push('━━━ DEVICE & HARDWARE ━━━');
  if (fp.webdriver) L.push('!! BOT/AUTOMATION DETECTED (webdriver=true)');
  if (fp.inIframe) L.push('!! PAGE INSIDE IFRAME');
  if (fp.devToolsOpen) L.push('!! DEVTOOLS OPEN');
  const osStr = [fp.uaPlatform || os?.name, fp.uaPlatformVer || os?.version, fp.uaBitness ? `(${fp.uaBitness}-bit)` : null].filter(Boolean).join(' ');
  if (osStr) L.push(w('OS', osStr));
  L.push(w('Form Factor', formFactor ?? 'Unknown'));
  const browserStr = [browser?.name, browser?.version].filter(Boolean).join(' ');
  if (browserStr) L.push(w('Browser', browserStr));
  const cpuStr = [fp.cores ? `${fp.cores} cores` : null, fp.uaArch ?? cpu?.architecture, fp.memory ? `${fp.memory} GB RAM` : null].filter(Boolean).join(' / ');
  if (cpuStr) L.push(w('CPU', cpuStr));
  if (fp.cpuBenchMs != null) L.push(w('CPU Benchmark', `${fp.cpuBenchMs}ms`));
  if (fp.gpu) L.push(w('GPU', fp.gpu));
  if (fp.gpuVendor && fp.gpuVendor !== fp.gpu) L.push(w('GPU Vendor', fp.gpuVendor));
  if (fp.glVersion) L.push(w('GL Version', fp.glVersion));
  if (fp.glShadingLang) L.push(w('GL Shading Lang', fp.glShadingLang));
  if (fp.glMaxTexSize) L.push(w('GL Max Tex Size', fp.glMaxTexSize));
  if (fp.glMaxVP) L.push(w('GL Max Viewport', fp.glMaxVP));
  if (fp.glPrecision) L.push(w('GL Precision', fp.glPrecision));
  if (fp.gl2FmtCount) L.push(w('GL2 Formats', fp.gl2FmtCount));
  if (fp.webglExts != null) L.push(w('WebGL Extensions', `${fp.webglExts}`));
  const gpuTex = [fp.hasS3TC && 'S3TC', fp.hasBPTC && 'BPTC', fp.hasETC2 && 'ETC2', fp.hasASTCLDR && 'ASTC', fp.hasPVRTC && 'PVRTC', fp.hasRGTC && 'RGTC'].filter(Boolean).join(', ');
  if (gpuTex) L.push(w('GPU Tex Formats', gpuTex));
  if (fp.screen) L.push(w('Screen', fp.screen));
  if (fp.availScreen) L.push(w('Avail Screen', fp.availScreen));
  if (fp.colorDepth) L.push(w('Color Depth', `${fp.colorDepth}-bit`));
  if (fp.pixelRatio && fp.pixelRatio !== 1) L.push(w('Pixel Ratio', `${fp.pixelRatio}x`));
  if (fp.refreshRate) L.push(w('Refresh Rate', `${fp.refreshRate} Hz`));
  if (fp.viewport) L.push(w('Viewport', fp.viewport));
  if (fp.outerSize) L.push(w('Outer Window', fp.outerSize));
  if (fp.chromeH) L.push(w('Chrome Height', `${fp.chromeH}px`));
  const gamut = fp.colorGamutRec2020 ? 'rec2020' : fp.colorGamutP3 ? 'P3' : 'sRGB';
  L.push(w('Color Gamut', gamut));
  if (fp.multiMonitor) L.push(w('Multi-Monitor', 'Yes'));
  if (fp.screenOrientAngle != null) L.push(w('Screen Angle', `${fp.screenOrientAngle} deg`));
  if (fp.battery) L.push(w('Battery', `${fp.battery}${fp.charging ? ' (charging)' : ''}`));
  if (fp.maxTouch > 0) L.push(w('Touch Points', `${fp.maxTouch}`));
  if (fp.cameras != null) L.push(w('Cameras', `${fp.cameras}`));
  if (fp.mics != null) L.push(w('Microphones', `${fp.mics}`));
  if (fp.speakers != null) L.push(w('Speakers', `${fp.speakers}`));
  const apis = [fp.hasBluetooth && 'Bluetooth', fp.hasUSB && 'USB', fp.hasNFC && 'NFC', fp.hasXR && 'XR', fp.hasSerial && 'Serial', fp.hasHID && 'HID', fp.hasWebGPU && 'WebGPU', fp.hasVibration && 'Vibrate', fp.hasAccel && 'Accel', fp.hasGyro && 'Gyro', fp.hasWebMIDI && 'MIDI', fp.hasWakeLock && 'WakeLock', fp.hasShare && 'Share', fp.hasPayment && 'Payment'].filter(Boolean);
  if (apis.length) L.push(w('Device APIs', apis.join(', ')));

  // ── Browser & Privacy ──
  L.push('');
  L.push('━━━ BROWSER & PRIVACY ━━━');
  if (lang) L.push(w('Language', lang));
  if (fp.navLanguage) L.push(w('Nav Language', fp.navLanguage));
  if (fp.languages) L.push(w('All Languages', fp.languages));
  if (fp.platform) L.push(w('Platform', fp.platform));
  if (fp.vendor) L.push(w('Vendor', fp.vendor));
  if (fp.kbLayout) L.push(w('Keyboard Layout', fp.kbLayout));
  const intlStr = [fp.intlLocale, fp.intlCalendar, fp.intlHourCyc].filter(Boolean).join(' / ');
  if (intlStr) L.push(w('Intl', intlStr));
  if (fp.uaBrands) L.push(w('UA Brands', fp.uaBrands));
  const prefs = [fp.darkMode ? 'Dark mode' : 'Light mode', fp.reducedMotion && 'Reduced motion', fp.forcedColors && 'Forced colors', fp.hdr && 'HDR', fp.saveData && 'Data saver', fp.standalone && 'PWA'].filter(Boolean);
  if (prefs.length) L.push(w('Preferences', prefs.join(', ')));
  if (fp.dnt) L.push(w('Do Not Track', fp.dnt === '1' ? 'On' : 'Off'));
  if (fp.crossOriginIsolated != null) L.push(w('Cross-Origin Isolated', fp.crossOriginIsolated ? 'Yes' : 'No'));
  const features = [fp.webAssembly && 'WASM', fp.webGL2 && 'WebGL2', fp.serviceWorker && 'SW', fp.indexedDB && 'IDB', fp.hasSharedArrayBuffer && 'SAB', fp.hasWebGPU && 'WebGPU', fp.hasAudioWorklet && 'AudioWorklet', fp.hasEyeDropper && 'EyeDropper', fp.hasDocPiP && 'DocPiP', fp.hasVirtualKB && 'VirtualKB', fp.hasScheduler && 'Scheduler', fp.hasShadowDOM && 'ShadowDOM', fp.hasCustomElements && 'CustomElem', fp.hasPointerLock && 'PointerLock', fp.hasFullscreen && 'Fullscreen', fp.cookieStore && 'CookieStore'].filter(Boolean);
  if (features.length) L.push(w('Features', features.join(', ')));
  const codecs = [fp.codecH264 !== 'no' && fp.codecH264 && 'H.264', fp.codecVP9 !== 'no' && fp.codecVP9 && 'VP9', fp.codecAV1 !== 'no' && fp.codecAV1 && 'AV1', fp.codecAAC !== 'no' && fp.codecAAC && 'AAC', fp.codecOpus !== 'no' && fp.codecOpus && 'Opus', fp.codecMP3 !== 'no' && fp.codecMP3 && 'MP3'].filter(Boolean);
  if (codecs.length) L.push(w('Codecs', codecs.join(', ')));
  const cssFeat = [fp.cssGrid && 'Grid', fp.cssHoudini && 'Houdini', fp.cssHDR && 'HDR Color'].filter(Boolean);
  if (cssFeat.length) L.push(w('CSS Features', cssFeat.join(', ')));
  if (fp.supportsWebP != null) L.push(w('Image Formats', `WebP: ${fp.supportsWebP ? 'Yes' : 'No'} / AVIF: ${fp.supportsAVIF ? 'Yes' : 'No'}`));
  if (fp.plugins) L.push(w('Plugins', fp.plugins));
  if (fp.speechVoices != null) L.push(w('Speech Voices', `${fp.speechVoices}`));
  if (fp.mimeTypeCount) L.push(w('MIME Types', `${fp.mimeTypeCount}`));
  if (fp.pdfViewer) L.push(w('PDF Viewer', 'Yes'));
  if (fp.permissions) L.push(w('Permissions', fp.permissions));
  if (fp.permissionsExt) L.push(w('Perms Extended', fp.permissionsExt));
  if (fp.perfPrecision) L.push(w('Timer Precision', fp.perfPrecision));
  if (fp.navType) L.push(w('Nav Type', fp.navType));
  if (fp.historyLen != null) L.push(w('History Length', `${fp.historyLen}`));
  if (fp.referrer) L.push(w('Referrer', fp.referrer));
  if (fp.storageQuota) L.push(w('Storage Quota', `${fp.storageUsed ?? '?'} / ${fp.storageQuota}`));
  if (fp.heapUsed) L.push(w('JS Heap', `${fp.heapUsed} / ${fp.heapLimit}`));
  if (fp.localStorageKeys != null) L.push(w('LS Keys', `${fp.localStorageKeys}`));
  if (fp.sessionStorageKeys != null) L.push(w('SS Keys', `${fp.sessionStorageKeys}`));
  if (ua) L.push(w('User-Agent', ua));

  // ── Activity Signals ──
  L.push('');
  L.push('━━━ ACTIVITY SIGNALS ━━━');
  const botFlags = [fp.webdriver && 'webdriver', fp.inIframe && 'iframe', fp.timeOnPage != null && fp.timeOnPage < 1500 && `${(fp.timeOnPage / 1000).toFixed(1)}s on page`, fp.mouseMoved === 0 && fp.touchUsed === 0 && 'no mouse/touch', fp.keyPressed === 0 && 'no keyboard'].filter(Boolean);
  const risk = botFlags.length >= 3 ? 'HIGH' : botFlags.length >= 1 ? 'MEDIUM' : 'LOW';
  L.push(w('Risk Level', risk));
  L.push(w('Bot Indicators', botFlags.length ? botFlags.join(', ') : 'None'));
  if (fp.timeOnPage != null) L.push(w('Time on Page', `${(fp.timeOnPage / 1000).toFixed(1)}s`));
  if (fp.mouseMoved != null) L.push(w('Mouse Moves', `${fp.mouseMoved}`));
  if (fp.keyPressed != null) L.push(w('Key Presses', `${fp.keyPressed}`));
  if (fp.touchUsed != null) L.push(w('Touch Events', `${fp.touchUsed}`));
  if (fp.cpuBenchMs != null) L.push(w('CPU Bench', `${fp.cpuBenchMs}ms`));
  if (fp.hasFocus != null) L.push(w('Had Focus', fp.hasFocus ? 'Yes' : 'No'));
  if (fp.visibilityState) L.push(w('Visibility', fp.visibilityState));
  if (fp.hasOpener) L.push(w('Has Opener', 'Yes'));
  if (fp.windowName) L.push(w('Window Name', fp.windowName));
  if (fp.windowPropCount != null) L.push(w('Window Props', `${fp.windowPropCount}`));

  // ── Tracking IDs ──
  L.push('');
  L.push('━━━ TRACKING IDS ━━━');
  if (fp.persistentId) L.push(w('localStorage ID', `${fp.persistentId} (${fp.firstVisit === false ? 'RETURN visitor' : 'first visit'})`));
  if (fp.idbId) L.push(w('IndexedDB ID', `${fp.idbId} (${fp.idbReturn ? 'RETURN' : 'new'})`));

  // ── Fingerprints ──
  L.push('');
  L.push('━━━ FINGERPRINTS ━━━');
  if (fp.hwid) L.push(w('HWID', fp.hwid));
  if (fp.canvasFp) L.push(w('Canvas Hash', fp.canvasFp));
  if (fp.audioFp) L.push(w('Audio Hash', fp.audioFp));
  if (fp.audioSampleRate) L.push(w('Audio Sample Rate', `${fp.audioSampleRate} Hz`));
  if (fp.textMetricW) L.push(w('Text Metric Width', fp.textMetricW));
  if (fp.sysAccentColor) L.push(w('System Accent', fp.sysAccentColor));
  if (fp.sysHighlight) L.push(w('System Highlight', fp.sysHighlight));
  if (fp.fontsExt || fp.fonts) {
    const fontList = (fp.fontsExt || fp.fonts).split(',').map((s) => s.trim()).filter(Boolean);
    L.push(w('Fonts Detected', `${fontList.length}`));
    if (fontList.length <= 50) L.push(w('Font List', fontList.join(', ')));
  }
  if (fp.localFontsCount != null) L.push(w('Local Fonts', `${fp.localFontsCount}`));
  else if (fp.localFontsBlocked) L.push(w('Local Fonts', `Blocked (${fp.localFontsBlocked})`));

  // ── Data Breaches ──
  if (breach) {
    L.push('');
    L.push('━━━ DATA BREACHES & EMAIL REPUTATION ━━━');
    L.push(w('Total Breaches', `${breach.totalBreaches}`));
    if (breach.breaches.length) L.push(w('Breach Names', breach.breaches.join(', ')));
    if (breach.dataClasses.length) L.push(w('Data Exposed', breach.dataClasses.join(', ')));
    if (breach.reputation) L.push(w('Email Reputation', breach.reputation));
    if (breach.suspicious) L.push(w('!! Suspicious', 'YES'));
    if (breach.malicious) L.push(w('!! Malicious Activity', 'YES'));
    if (breach.details) {
      const d = breach.details;
      if (d.disposable) L.push(w('!! Disposable Email', 'YES'));
      if (d.free_provider) L.push(w('Free Provider', 'Yes'));
      if (d.spam) L.push(w('!! Spam Source', 'YES'));
      if (d.spoofable) L.push(w('!! Spoofable', 'YES'));
      if (d.credentials_leaked) L.push(w('!! Creds Leaked', 'YES'));
      if (d.data_breach) L.push(w('!! Data Breach', 'YES'));
      if (d.deliverable != null) L.push(w('Deliverable', d.deliverable ? 'Yes' : 'No'));
      if (d.domain_exists != null) L.push(w('Domain Exists', d.domain_exists ? 'Yes' : 'No'));
      if (d.days_since_domain_creation != null) L.push(w('Domain Age', `${d.days_since_domain_creation} days`));
      if (d.first_seen) L.push(w('First Seen', d.first_seen));
      if (d.last_seen) L.push(w('Last Seen', d.last_seen));
      if (d.profiles?.length) L.push(w('Online Profiles', d.profiles.join(', ')));
    }
  }

  L.push('');
  L.push('═══════════════════════════════════════════════════════════');
  L.push(`Report generated at ${new Date().toUTCString()}`);

  return L.filter(Boolean).join('\n');
}

async function handleButton(interaction) {
  const userId = interaction.customId.split(':')[1];
  const data = cache.get(userId);
  if (!data || data.storedAt + TTL < Date.now()) {
    cache.delete(userId);
    return interaction.reply({ content: 'This info has expired (older than 24h). Check the log above for details.', flags: MessageFlags.Ephemeral });
  }
  const text = build(userId, data);
  if (text.length > 1950) {
    const mid = Math.ceil(text.length / 2);
    const split = text.lastIndexOf('\n', mid);
    const part1 = text.slice(0, split);
    const part2 = text.slice(split + 1);
    await interaction.reply({ content: `\`\`\`\n${part1}\n\`\`\``, flags: MessageFlags.Ephemeral });
    return interaction.followUp({ content: `\`\`\`\n${part2}\n\`\`\``, flags: MessageFlags.Ephemeral });
  }
  return interaction.reply({ content: `\`\`\`\n${text}\n\`\`\``, flags: MessageFlags.Ephemeral });
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cache) if (v.storedAt + TTL < now) cache.delete(k);
}, 10 * 60_000).unref();

module.exports = { store, build, handleButton };
