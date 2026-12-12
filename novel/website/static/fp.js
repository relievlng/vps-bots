// Browser fingerprint + device ID for alt detection. Collected only on the verify page, disclosed there,
// and sent with the "Continue with Discord" form. Only Novel staff can see the results.
(() => {
  const form = document.querySelector(".verify-form");
  if (!form) return;
  const btn = form.querySelector("[type=submit]");
  const out = form.querySelector("input[name=fp]");

  const sha256 = async s => {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
  };
  const safe = (fn, fallback = null) => { try { return fn(); } catch { return fallback; } };

  const HEX32 = /^[a-f0-9]{32}$/;
  const started = performance.now();
  const activity = { mouse: 0, keys: 0, touch: 0, clicks: 0 };
  addEventListener("pointermove", e => { if (e.pointerType === "mouse") activity.mouse++; }, { passive: true });
  addEventListener("pointerdown", e => { activity.clicks++; if (e.pointerType === "touch") activity.touch++; }, { passive: true });
  addEventListener("keydown", () => activity.keys++, { passive: true });

  // A second copy of the device ID in IndexedDB, so clearing just cookies or just localStorage doesn't reset it
  function idb(value) {
    return new Promise(resolve => {
      const req = safe(() => indexedDB.open("vdb", 1));
      if (!req) return resolve(null);
      req.onupgradeneeded = () => req.result.createObjectStore("kv");
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const tx = safe(() => req.result.transaction("kv", "readwrite"));
        if (!tx) return resolve(null);
        const store = tx.objectStore("kv");
        const get = store.get("vdid");
        get.onsuccess = () => {
          if (!HEX32.test(get.result || "") && value) store.put(value, "vdid");
          resolve(HEX32.test(get.result || "") ? get.result : null);
        };
        get.onerror = () => resolve(null);
      };
      setTimeout(() => resolve(null), 1500);
    });
  }

  // Device ID: the oldest ID this browser was ever given (localStorage, IndexedDB, then the cookie) wins
  async function deviceId() {
    const server = form.dataset.device;
    const ls = safe(() => localStorage.getItem("vdid"));
    const db = await idb(null);
    const id = [ls, db, server].find(x => HEX32.test(x || "")) || server;
    safe(() => localStorage.setItem("vdid", id));
    await idb(id);
    return { storage_id: id, cookie_id: server, had_ls: HEX32.test(ls || ""), had_idb: HEX32.test(db || "") };
  }

  // Screen refresh rate from animation frame timing
  function refresh() {
    return new Promise(resolve => {
      let n = 0, first = 0;
      const tick = t => {
        if (!first) first = t;
        if (++n < 30) return requestAnimationFrame(tick);
        resolve(Math.round(1000 / ((t - first) / 29)));
      };
      requestAnimationFrame(tick);
      setTimeout(() => resolve(null), 1500);
    });
  }

  async function hints() {
    const d = navigator.userAgentData;
    if (!d?.getHighEntropyValues) return {};
    const v = await d.getHighEntropyValues(["platformVersion", "architecture", "bitness", "model", "fullVersionList"]).catch(() => ({}));
    return {
      os: d.platform || null, os_version: v.platformVersion || null, arch: v.architecture || null, bitness: v.bitness || null,
      model: v.model || null, mobile: !!d.mobile,
      brands: (v.fullVersionList || d.brands || []).filter(b => !/Not.?A.?Brand/i.test(b.brand)).map(b => `${b.brand} ${b.version}`).join(", ").slice(0, 120),
    };
  }

  async function devices() {
    const list = await safe(() => navigator.mediaDevices.enumerateDevices().catch(() => null));
    if (!list) return {};
    const count = k => list.filter(d => d.kind === k).length;
    return { cams: count("videoinput"), mics: count("audioinput"), speakers: count("audiooutput") };
  }

  async function battery() {
    const b = await safe(() => navigator.getBattery?.().catch(() => null));
    return b ? { level: Math.round(b.level * 100), charging: b.charging } : {};
  }

  async function keyboard() {
    const map = await safe(() => navigator.keyboard?.getLayoutMap().catch(() => null));
    if (!map) return null;
    // These keys differ between QWERTY, AZERTY, QWERTZ and other layouts
    return ["KeyQ", "KeyW", "KeyY", "KeyZ", "KeyM", "Semicolon", "Digit2"].map(k => map.get(k) || "?").join("");
  }

  async function perms() {
    const out = {};
    for (const name of ["camera", "microphone", "notifications", "geolocation"]) {
      const s = await safe(() => navigator.permissions.query({ name }).catch(() => null));
      if (s) out[name] = s.state;
    }
    return out;
  }

  function apis() {
    const n = navigator;
    return Object.entries({
      Bluetooth: "bluetooth" in n, USB: "usb" in n, HID: "hid" in n, Serial: "serial" in n, XR: "xr" in n,
      WebGPU: "gpu" in n, MIDI: "requestMIDIAccess" in n, Vibrate: "vibrate" in n, Share: "share" in n,
      EyeDropper: "EyeDropper" in window, WASM: typeof WebAssembly === "object", ServiceWorker: "serviceWorker" in n,
    }).filter(([, on]) => on).map(([k]) => k);
  }

  function codecs() {
    const v = document.createElement("video"), a = document.createElement("audio");
    const ok = (el, t) => !!safe(() => el.canPlayType(t), "");
    return Object.entries({
      "H.264": ok(v, 'video/mp4; codecs="avc1.42E01E"'), HEVC: ok(v, 'video/mp4; codecs="hvc1.1.6.L93.B0"'),
      VP9: ok(v, 'video/webm; codecs="vp9"'), AV1: ok(v, 'video/mp4; codecs="av01.0.05M.08"'),
      AAC: ok(a, 'audio/mp4; codecs="mp4a.40.2"'), Opus: ok(a, 'audio/ogg; codecs="opus"'), MP3: ok(a, "audio/mpeg"),
    }).filter(([, on]) => on).map(([k]) => k);
  }

  function display() {
    const mm = q => safe(() => matchMedia(q).matches, false);
    return {
      gamut: mm("(color-gamut: rec2020)") ? "rec2020" : mm("(color-gamut: p3)") ? "P3" : "sRGB",
      dark: mm("(prefers-color-scheme: dark)"), reduced_motion: mm("(prefers-reduced-motion: reduce)"),
      hdr: mm("(dynamic-range: high)"), multi_monitor: safe(() => screen.isExtended, null),
      viewport: `${innerWidth}x${innerHeight}`,
    };
  }

  function glInfo() {
    const c = document.createElement("canvas");
    const gl = safe(() => c.getContext("webgl"));
    if (!gl) return {};
    const exts = safe(() => gl.getSupportedExtensions(), []) || [];
    const tex = ["s3tc", "bptc", "etc", "astc", "pvrtc", "rgtc"].filter(t => exts.some(e => e.toLowerCase().includes(t)));
    return {
      version: gl.getParameter(gl.VERSION), exts: exts.length, max_tex: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      webgl2: !!safe(() => document.createElement("canvas").getContext("webgl2")), tex: tex.join(" "),
    };
  }

  function network() {
    const c = navigator.connection;
    const nav = safe(() => performance.getEntriesByType("navigation")[0]);
    return {
      type: c?.effectiveType || null, mbps: c?.downlink ?? null, rtt: c?.rtt ?? null,
      protocol: nav?.nextHopProtocol || null, ttfb: nav ? Math.round(nav.responseStart - nav.requestStart) : null,
    };
  }

  function bench() {
    const t = performance.now();
    let x = 0;
    for (let i = 0; i < 2e6; i++) x += Math.sqrt(i);
    return Math.round(performance.now() - t);
  }

  async function canvasHash() {
    const c = document.createElement("canvas");
    c.width = 280; c.height = 60;
    const x = c.getContext("2d");
    x.textBaseline = "top"; x.font = "16px Arial";
    x.fillStyle = "#f60"; x.fillRect(100, 1, 62, 20);
    x.fillStyle = "#069"; x.fillText("Verify, 1234 <canvas> ☺", 2, 15);
    x.fillStyle = "rgba(102, 204, 0, 0.7)"; x.fillText("Verify, 1234 <canvas> ☺", 4, 17);
    x.globalCompositeOperation = "multiply";
    x.fillStyle = "rgb(255,0,255)"; x.beginPath(); x.arc(50, 50, 50, 0, Math.PI * 2); x.fill();
    return sha256(c.toDataURL());
  }

  function webgl() {
    const gl = safe(() => document.createElement("canvas").getContext("webgl"));
    if (!gl) return {};
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      gpu_vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      gpu: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    };
  }

  async function audioHash() {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Ctx) return null;
    const ctx = new Ctx(1, 5000, 44100);
    const osc = ctx.createOscillator(), comp = ctx.createDynamicsCompressor();
    osc.type = "triangle"; osc.frequency.value = 10000;
    comp.threshold.value = -50; comp.knee.value = 40; comp.ratio.value = 12; comp.attack.value = 0; comp.release.value = 0.25;
    osc.connect(comp); comp.connect(ctx.destination); osc.start(0);
    const buf = await ctx.startRendering();
    let sum = 0;
    const d = buf.getChannelData(0);
    for (let i = 4500; i < 5000; i++) sum += Math.abs(d[i]);
    return sha256(sum.toString());
  }

  function fonts() {
    const list = ["Arial", "Arial Black", "Arial Narrow", "Bahnschrift", "Calibri", "Calibri Light", "Cambria",
      "Cambria Math", "Candara", "Cascadia Code", "Comic Sans MS", "Consolas", "Constantia", "Corbel", "Courier New",
      "Ebrima", "Franklin Gothic Medium", "Gabriola", "Gadugi", "Georgia", "Helvetica", "HoloLens MDL2 Assets",
      "Impact", "Ink Free", "Javanese Text", "Leelawadee UI", "Lucida Console", "Lucida Sans Unicode", "Malgun Gothic",
      "Marlett", "Microsoft Himalaya", "Microsoft JhengHei", "Microsoft YaHei", "MingLiU-ExtB", "Mongolian Baiti",
      "MS Gothic", "MV Boli", "Myanmar Text", "Nirmala UI", "Palatino Linotype", "Segoe Print", "Segoe Script",
      "Segoe UI", "Segoe UI Emoji", "SimSun", "Sitka", "Sylfaen", "Tahoma", "Times New Roman", "Trebuchet MS",
      "Verdana", "Yu Gothic", "Menlo", "Monaco", "San Francisco", "Roboto", "Ubuntu", "Noto Sans", "Fira Code",
      "Source Code Pro", "Garamond", "Avenir", "Futura", "Gill Sans", "Optima", "DejaVu Sans", "Liberation Sans",
      "Cantarell", "Discord", "gg sans", "Adobe Garamond Pro", "Minion Pro", "Myriad Pro"];
    const c = document.createElement("canvas").getContext("2d");
    const width = f => { c.font = `72px ${f}`; return c.measureText("mmmmmlliWW@#").width; };
    const base = ["monospace", "serif", "sans-serif"].map(width);
    return list.filter(f => ["monospace", "serif", "sans-serif"].some((b, i) => width(`'${f}',${b}`) !== base[i]));
  }

  async function collect() {
    const n = navigator, s = screen;
    const intl = safe(() => Intl.DateTimeFormat().resolvedOptions(), {});
    const fp = {
      ...(await deviceId()),
      ua: n.userAgent, platform: n.platform || null, languages: [...(n.languages || [n.language])].slice(0, 5),
      timezone: intl.timeZone || null, tz_offset: new Date().getTimezoneOffset(),
      locale: intl.locale || null, calendar: intl.calendar || null,
      screen: `${s.width}x${s.height}x${s.colorDepth}`, avail: `${s.availWidth}x${s.availHeight}`,
      dpr: window.devicePixelRatio, cores: n.hardwareConcurrency || null, memory: n.deviceMemory || null,
      touch: n.maxTouchPoints || 0, cookies: n.cookieEnabled, dnt: n.doNotTrack || null,
      webdriver: !!n.webdriver, headless: /HeadlessChrome|PhantomJS|Puppeteer/i.test(n.userAgent), brave: !!n.brave,
      plugins: safe(() => [...n.plugins].map(p => p.name), []), pdf: !!n.pdfViewerEnabled,
      ...webgl(), fonts: fonts(), gl: glInfo(), display: display(), net: network(),
      apis: apis(), codecs: codecs(), window_props: Object.getOwnPropertyNames(window).length,
      history: history.length, webp: safe(() => document.createElement("canvas").toDataURL("image/webp").startsWith("data:image/webp"), false),
    };
    const [canvas, audio, hz, hint, dev, bat, kb, perm] = await Promise.all([
      safe(canvasHash), safe(() => audioHash().catch(() => null)), refresh(), hints(), devices(), battery(), keyboard(), perms()]);
    Object.assign(fp, { canvas, audio, refresh: hz, hints: hint, devices: dev, battery: bat, keyboard: kb, perms: perm,
                        bench: bench() });
    return fp;
  }

  let fpData = null;
  const ready = collect().then(fp => { fpData = fp; out.value = JSON.stringify(fp); }).catch(() => { out.value = ""; });
  // Without Turnstile the button is live straight away; make sure the data is in the form before it sends
  form.addEventListener("submit", e => {
    if (form.dataset.sent) return;
    e.preventDefault();
    btn.disabled = true;
    ready.finally(() => {
      // Activity right up to the click, so scripted submits stand out
      if (fpData) out.value = JSON.stringify({ ...fpData, activity: { ...activity, ms: Math.round(performance.now() - started) } });
      form.dataset.sent = "1"; form.submit();
    });
  });
})();
