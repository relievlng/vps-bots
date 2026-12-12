(() => {
  const $ = s => document.querySelector(s);
  const OUTCOME = {
    verified: ["Verified", "ok"], review: ["Held for review", "warn"], blocked: ["Blocked", "bad"],
    error: ["Failed", "bad"], already: ["Already verified", "info"], approved: ["Approved by staff", "ok"], kicked: ["Kicked", "bad"], banned: ["Banned", "bad"],
  };
  const METHOD = { web: "Web", button: "Button", captcha: "Captcha", manual: "Manual", review: "Staff review" };
  const EVENT = { join: "Joined", leave: "Left", ban: "Banned", unban: "Unbanned", nick: "Nickname changed",
    profile: "Profile changed", raid: "Raid alert" };
  const AVATAR0 = "https://cdn.discordapp.com/embed/avatars/0.png";
  let rows = [], loading = false;

  const when = ts => new Date(ts * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const ago = ts => {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  };
  const age = ts => {
    const d = Math.floor((Date.now() / 1000 - ts) / 86400);
    return d < 1 ? "new today" : d < 365 ? `${d}d old` : `${(d / 365).toFixed(1)}y old`;
  };
  function browser(ua) {
    if (!ua) return "";
    const b = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox"
      : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Other browser";
    const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS"
      : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
    return os ? `${b} on ${os}` : b;
  }
  function netTag(type) {
    if (!type) return "";
    const t = type.toLowerCase();
    const kind = t === "tor" || t === "vpn" ? "bad" : t === "hosting" || t.includes("proxy") || t === "socks" ? "warn" : "";
    const label = t === "vpn" ? "VPN" : t === "tor" ? "Tor" : t[0].toUpperCase() + t.slice(1);
    return `<span class="net-tag ${kind}">${esc(label)}</span>`;
  }
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  function render() {
    $("#rows").innerHTML = rows.length ? rows.map(r => {
      const [label, kind] = OUTCOME[r.outcome] || [r.outcome, "warn"];
      const reasons = r.reasons.map(x => x.replace(/^\+\d+ /, "").replace(/\*\*/g, "").replace(/<@\d+>/g, "a member"));
      const net = r.ip
        ? `<button class="link mono" data-q="${esc(r.ip)}" title="Show every account from this IP">${esc(r.ip)}</button>
           ${r.country ? `<span class="cc">${esc(r.country)}</span>` : ""}${netTag(r.ip_type)}
           ${r.shared ? `<button class="shared" data-q="${esc(r.ip)}">${plural(r.shared, "other account")}</button>` : ""}
           ${r.shared_device ? `<button class="shared dev" data-q="${esc(r.device_id)}" title="Same device ID">${r.shared_device} on same device</button>` : ""}
           <small>${esc([browser(r.user_agent), r.isp].filter(Boolean).join(" · "))}</small>`
        : `<span class="faint">${r.method === "web" ? "IP deleted" : "No IP (" + esc(METHOD[r.method] || r.method) + ")"}</span>
           ${r.shared_device ? `<button class="shared dev" data-q="${esc(r.device_id)}">${r.shared_device} on same device</button>` : ""}`;
      return `<div class="vlog-row">
        <div class="vlog-user">
          <img src="${esc(r.avatar_url || AVATAR0)}" alt="">
          <div><button class="link" data-user="${r.user_id}" title="Open account profile"><b>${esc(r.username)}</b></button>
            <small>${r.user_id}${r.account_ts ? " · " + age(r.account_ts) : ""}</small></div>
        </div>
        <div><button class="link" data-q="${r.guild_id}">${esc(r.guild_name || r.guild_id)}</button>
          <small title="${esc(when(r.ts))}">${ago(r.ts)} · ${esc(METHOD[r.method] || r.method)}</small></div>
        <div class="vlog-net">${net}</div>
        <div title="${esc(reasons.join("\n"))}">${r.score == null ? `<span class="faint">-</span>` : `<span class="score ${r.score >= 50 ? "hi" : ""}">${r.score}</span>`}</div>
        <div><span class="status ${kind}">${label}</span></div>
      </div>`;
    }).join("") : `<div class="empty">No verifications match.</div>`;
  }

  async function load(append = false) {
    if (loading) return;
    loading = true;
    const params = new URLSearchParams({ q: $("#q").value.trim(), outcome: document.querySelector("#outcome input:checked").value });
    if (append && rows.length) params.set("before", rows[rows.length - 1].id);
    try {
      const d = await api("GET", "/api/staff/verifications?" + params);
      rows = append ? rows.concat(d.rows) : d.rows;
      render();
      $("#more").hidden = !d.more;
      $("#day").innerHTML = [[d.day.total, "Attempts (24h)"], [d.day.verified, "Verified (24h)"],
        [d.day.stopped, "Held or blocked (24h)"], [d.day.ips, "Unique IPs (24h)"]]
        .map(([v, l]) => `<div class="card mini-stat"><b>${v.toLocaleString()}</b><span>${l}</span></div>`).join("");
      $("#retention").textContent = d.retention_days
        ? `IP addresses, network details, browsers and fingerprint details are deleted ${d.retention_days} days after each verification. Device IDs are kept to link alts.`
        : "IP addresses are kept until you delete them (IP_RETENTION_DAYS=0).";
    } catch (e) { toast(e.message, false); }
    finally { loading = false; }
  }

  // ─── Account profile ─────────────────────────────────────
  const drawer = $("#drawer"), bg = $("#drawer-bg");
  function closeProfile() { drawer.classList.remove("open"); bg.classList.remove("open"); drawer.setAttribute("aria-hidden", "true"); }
  bg.onclick = closeProfile;
  addEventListener("keydown", e => { if (e.key === "Escape") closeProfile(); });

  function eventText(e) {
    const d = e.detail || {};
    if (e.kind === "join") return [d.invite ? `invite ${d.invite}` : "", d.account_age_days != null ? `account ${d.account_age_days}d old` : ""].filter(Boolean).join(" · ");
    if (e.kind === "leave") return d.stayed_hours != null ? `stayed ${d.stayed_hours < 48 ? d.stayed_hours + "h" : Math.round(d.stayed_hours / 24) + "d"}` : "";
    if (e.kind === "nick") return `${d.old || "none"} to ${d.new || "none"}`;
    if (e.kind === "profile") return Object.entries(d).filter(([k]) => k !== "avatar").map(([k, v]) => `${k.replace("_", " ")}: ${v.old} to ${v.new}`)
      .concat("avatar" in d ? ["new avatar"] : []).join(" · ");
    return d.name || "";
  }

  const kv = items => {
    const rows = items.filter(([, v]) => v !== "" && v != null && v !== false);
    return rows.length ? `<dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>` : "";
  };
  const yes = (on, good = true) => `<span class="net-tag ${on === good ? "ok" : "bad"}">${on ? "On" : "Off"}</span>`;
  const join = (...xs) => esc(xs.filter(x => x !== "" && x != null && x !== false).join(" · "));
  const mono = s => s ? `<span class="mono">${esc(s)}</span>` : "";

  function osName(fp) {
    const h = fp.hints || {};
    if (h.os === "Windows" && h.os_version) return `Windows ${parseInt(h.os_version) >= 13 ? "11" : "10"} (${h.os_version})`;
    return h.os ? `${h.os}${h.os_version ? " " + h.os_version : ""}` : (fp.platform || "");
  }

  function accountRows(a) {
    if (!a) return `<p class="p-empty">No account details. They haven't verified on the website since this was added, or it was deleted.</p>`;
    return kv([
      ["Email", a.email ? `${mono(a.email)} ${a.email_verified ? `<span class="net-tag ok">Verified</span>` : `<span class="net-tag bad">Not verified</span>`}` : `<span class="faint">Not shared</span>`],
      ["2FA", a.mfa == null ? "" : yes(!!a.mfa)],
      ["Nitro", esc(a.nitro || "None")],
      ["Locale", esc(a.locale || "")],
      ["Avatar", a.custom_avatar ? "Custom" : `<span class="net-tag warn">Default</span>`],
      ["Display name", esc(a.global_name || "")],
    ]);
  }

  function hardwareRows(fp) {
    const d = fp.display || {}, dev = fp.devices || {}, bat = fp.battery || {}, h = fp.hints || {}, gl = fp.gl || {};
    return kv([
      ["OS", join(osName(fp), h.arch && `${h.arch}${h.bitness ? "-" + h.bitness : ""}`, h.mobile ? "mobile" : (fp.touch ? "touch screen" : "desktop"), h.model)],
      ["GPU", esc([fp.gpu, fp.gpu_vendor].filter(Boolean).join(" · "))],
      ["WebGL", join(gl.version, gl.webgl2 && "WebGL2", gl.exts && `${gl.exts} extensions`, gl.tex && `tex ${gl.tex}`)],
      ["Screen", join(fp.screen, fp.dpr && `${fp.dpr}x`, fp.refresh && `${fp.refresh} Hz`, d.gamut, d.hdr && "HDR")],
      ["Monitors", d.multi_monitor == null ? "" : d.multi_monitor ? "Multiple" : "One"],
      ["Viewport", esc(d.viewport || "")],
      ["CPU / RAM", join(fp.cores && `${fp.cores} cores`, fp.memory && `${fp.memory} GB+ RAM`, fp.bench != null && `bench ${fp.bench}ms`)],
      ["Battery", bat.level != null ? join(`${bat.level}%`, bat.charging ? "charging" : "on battery") : ""],
      ["Devices", dev.cams != null ? join(`${dev.cams} camera${dev.cams === 1 ? "" : "s"}`, `${dev.mics} mic${dev.mics === 1 ? "" : "s"}`, `${dev.speakers} speaker${dev.speakers === 1 ? "" : "s"}`) : ""],
      ["Keyboard", fp.keyboard ? mono(fp.keyboard) + ` <small class="faint">${/^qwy/.test(fp.keyboard) ? "QWERTY" : /^azy/.test(fp.keyboard) ? "AZERTY" : /^qwz/.test(fp.keyboard) ? "QWERTZ" : "other layout"}</small>` : ""],
      ["APIs", esc((fp.apis || []).join(" · "))],
    ]);
  }

  function browserRows(fp) {
    const d = fp.display || {}, n = fp.net || {}, h = fp.hints || {}, perms = fp.perms || {};
    return kv([
      ["Browser", join(browser(fp.ua), h.brands)],
      ["Languages", join((fp.languages || []).join(", "), fp.locale, fp.calendar)],
      ["Time zone", join(fp.timezone, fp.tz_offset != null && `UTC${fp.tz_offset <= 0 ? "+" : "-"}${Math.abs(fp.tz_offset / 60)}`)],
      ["Prefs", join(d.dark ? "Dark mode" : "Light mode", d.reduced_motion && "Reduced motion", fp.dnt === "1" && "Do Not Track")],
      ["Connection", join(n.type, n.mbps != null && `${n.mbps} Mbps`, n.rtt != null && `${n.rtt}ms RTT`, n.protocol, n.ttfb != null && `TTFB ${n.ttfb}ms`)],
      ["Codecs", esc((fp.codecs || []).join(" · "))],
      ["Formats", join(fp.webp && "WebP", fp.pdf && "PDF viewer")],
      ["Plugins", esc(Array.isArray(fp.plugins) ? fp.plugins.join(", ") : "")],
      ["Permissions", esc(Object.entries(perms).map(([k, v]) => `${k}: ${v}`).join(" · "))],
      ["User agent", fp.ua ? `<small class="mono">${esc(fp.ua)}</small>` : ""],
    ]);
  }

  function activityRows(fp) {
    const a = fp.activity || {};
    const bot = fp.webdriver || fp.headless;
    const idle = a.ms != null && !(a.mouse || a.keys || a.touch || a.clicks);
    return kv([
      ["Automation", bot ? `<span class="net-tag bad">Bot browser detected</span>` : idle ? `<span class="net-tag warn">No mouse or keyboard input</span>` : `<span class="net-tag ok">Looks human</span>`],
      ["Time on page", a.ms != null ? `${(a.ms / 1000).toFixed(1)}s` : ""],
      ["Input", a.ms != null ? join(`mouse ${a.mouse}`, `keys ${a.keys}`, `clicks ${a.clicks}`, `touch ${a.touch}`) : ""],
      ["Visit", join(fp.history != null && `history ${fp.history}`, fp.window_props && `${fp.window_props} window props`)],
    ]);
  }

  function fpRows(fp) {
    if (!fp) return `<p class="p-empty">No browser data. They haven't used web verification, or it was deleted.</p>`;
    const first = fp.had_ls === false && fp.had_idb === false;
    return kv([
      ["Device ID", fp.storage_id ? `${mono(fp.storage_id)} ${first ? `<span class="net-tag">First visit</span>` : `<span class="net-tag warn">Seen before</span>`}${fp.cookie_id && fp.cookie_id !== fp.storage_id ? `<br><small class="faint">cookie ${esc(fp.cookie_id)} (cleared cookies)</small>` : ""}` : ""],
      ["Stored in", join(fp.had_ls && "localStorage", fp.had_idb && "IndexedDB")],
      ["Canvas", mono((fp.canvas || "").slice(0, 24))],
      ["Audio", mono((fp.audio || "").slice(0, 24))],
      ["Fonts", fp.fonts ? `${fp.fonts.length} detected <small class="faint">${esc(fp.fonts.slice(0, 10).join(", "))}${fp.fonts.length > 10 ? ` (+${fp.fonts.length - 10} more)` : ""}</small>` : ""],
    ]);
  }

  async function openProfile(uid) {
    drawer.innerHTML = `<div class="drawer-head"><div class="skeleton" style="width:48px;height:48px;border-radius:50%"></div>
      <div class="skeleton" style="width:180px;height:18px"></div></div><section><div class="empty">Loading…</div></section>`;
    drawer.classList.add("open"); bg.classList.add("open"); drawer.setAttribute("aria-hidden", "false");
    let p;
    try { p = await api("GET", `/api/staff/user/${uid}`); }
    catch (e) { drawer.querySelector("section").innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }

    const latestNet = p.checks.find(c => c.ip || c.isp) || {};
    const banned = p.bans.length;
    drawer.innerHTML = `
      <div class="drawer-head">
        <img src="${esc(p.avatar_url || AVATAR0)}" alt="">
        <div><h2>${esc(p.username || p.user_id)}</h2>
          <small>${p.user_id}${p.account_ts ? " · created " + new Date(p.account_ts * 1000).toLocaleDateString() + " (" + age(p.account_ts) + ")" : ""}</small></div>
        <button class="icon-btn" id="p-close" title="Close"><svg class="i"><use href="#i-x"/></svg></button>
      </div>
      <section><div class="p-stats">
        <div><b>${p.linked.length}</b><span>Linked accounts</span></div>
        <div><b>${p.devices}</b><span>Devices</span></div>
        <div><b>${p.ips}</b><span>IP addresses</span></div>
        <div><b style="color:${banned ? "var(--red)" : "inherit"}">${banned}</b><span>Servers banned in</span></div>
      </div></section>
      <section><h3>Linked accounts</h3><div class="p-list">${p.linked.length ? p.linked.map(l => `
        <div><img src="${esc(l.avatar_url || AVATAR0)}" alt="">
          <div class="grow"><button class="link" data-user="${l.user_id}">${esc(l.username || l.user_id)}</button>
            <small>${l.user_id} · last seen ${ago(l.ts)}</small></div>
          <div class="chips">${l.via.map(v => `<span class="net-tag ${v === "device" || v === "email" ? "bad" : v === "fingerprint" ? "warn" : ""}">${{ ip: "Same IP", device: "Same device", email: "Same email inbox", fingerprint: "Same fingerprint" }[v]}</span>`).join("")}
            ${l.bans ? `<span class="net-tag bad">Banned in ${l.bans}</span>` : ""}</div>
        </div>`).join("") : `<p class="p-empty">No other accounts share a device, email, fingerprint or IP with this one.</p>`}</div></section>
      <section><h3>Discord account</h3>${accountRows(p.account)}</section>
      <section><h3>Network &amp; location</h3>${latestNet.ip || latestNet.isp ? `<dl class="kv">
        <dt>Last IP</dt><dd><span class="mono">${esc(latestNet.ip || "deleted")}</span> ${latestNet.country ? `<span class="cc">${esc(latestNet.country)}</span>` : ""} ${netTag(latestNet.ip_type)}
          ${latestNet.ip && latestNet.ip.includes(":") ? `<span class="net-tag">IPv6</span>` : ""}</dd>
        ${latestNet.geo ? `<dt>Location</dt><dd>${esc(latestNet.geo)} <small class="faint">(from IP, approximate)</small></dd>` : ""}
        ${latestNet.isp ? `<dt>Provider</dt><dd>${esc(latestNet.isp)}${latestNet.asn ? ` <span class="faint">${esc(latestNet.asn)}</span>` : ""}</dd>` : ""}
        ${latestNet.ip_tz || p.fingerprint?.timezone ? `<dt>Time zones</dt><dd>IP ${esc(latestNet.ip_tz || "unknown")} · browser ${esc(p.fingerprint?.timezone || "unknown")}
          ${latestNet.ip_tz && p.fingerprint?.timezone && latestNet.ip_tz.split("/")[0] !== p.fingerprint.timezone.split("/")[0] ? `<span class="net-tag bad">Mismatch</span>` : latestNet.ip_tz && p.fingerprint?.timezone ? `<span class="net-tag ok">Match</span>` : ""}</dd>` : ""}
        <dt>All IPs</dt><dd>${[...new Set(p.checks.map(c => c.ip).filter(Boolean))].map(ip => `<span class="mono">${esc(ip)}</span>`).join("<br>") || "None kept"}</dd>
      </dl>` : `<p class="p-empty">No network data kept.</p>`}</section>
      ${p.fingerprint ? `<section><h3>Hardware</h3>${hardwareRows(p.fingerprint)}</section>
      <section><h3>Browser</h3>${browserRows(p.fingerprint)}</section>
      <section><h3>Activity</h3>${activityRows(p.fingerprint)}</section>` : ""}
      <section><h3>Fingerprints</h3>${fpRows(p.fingerprint)}</section>
      <section><h3>Verifications</h3><div class="p-list">${p.checks.length ? p.checks.slice(0, 25).map(c => {
        const [label, kind] = OUTCOME[c.outcome] || [c.outcome, "warn"];
        return `<div><div class="grow"><b>${esc(c.guild_name || c.guild_id)}</b>
          <small title="${esc(when(c.ts))}">${ago(c.ts)} · ${esc(METHOD[c.method] || c.method)}${c.score != null ? " · risk " + c.score : ""}</small>
          ${c.reasons.length ? `<small>${esc(c.reasons.map(x => x.replace(/^\+\d+ /, "").replace(/\*\*/g, "").replace(/<@\d+>/g, "a member")).join(" · "))}</small>` : ""}</div>
          <span class="status ${kind}">${label}</span></div>`;
      }).join("") : `<p class="p-empty">Never verified.</p>`}</div></section>
      <section><h3>History</h3><div class="p-list">${p.events.length ? p.events.map(e => `
        <div><div class="grow"><b>${esc(EVENT[e.kind] || e.kind)}</b> <span class="faint">in ${esc(e.guild_name || e.guild_id || "all servers")}</span>
          <small title="${esc(when(e.ts))}">${ago(e.ts)}${eventText(e) ? " · " + esc(eventText(e)) : ""}</small></div></div>`).join("")
        : `<p class="p-empty">No joins, leaves or profile changes recorded yet.</p>`}</div></section>
      ${banned ? `<section><h3>Bans</h3><div class="p-list">${p.bans.map(b => `<div><div class="grow"><b>${esc(b.guild_name || b.guild_id)}</b>
        <small>${esc(b.reason || "No reason given")}</small></div></div>`).join("")}</div></section>` : ""}`;
    $("#p-close").onclick = closeProfile;
  }
  drawer.addEventListener("click", e => {
    const u = e.target.closest("[data-user]");
    if (u) openProfile(u.dataset.user);
  });

  let timer;
  $("#q").addEventListener("input", () => {
    $("#clear").hidden = !$("#q").value;
    clearTimeout(timer); timer = setTimeout(() => load(), 300);
  });
  $("#clear").onclick = () => { $("#q").value = ""; $("#clear").hidden = true; load(); };
  $("#outcome").addEventListener("change", () => load());
  $("#more-btn").onclick = () => load(true);
  $("#rows").addEventListener("click", e => {
    const u = e.target.closest("[data-user]");
    if (u) return openProfile(u.dataset.user);
    const b = e.target.closest("[data-q]");
    if (!b) return;
    $("#q").value = b.dataset.q; $("#clear").hidden = false;
    scrollTo({ top: 0, behavior: "smooth" }); load();
  });
  load();
})();
