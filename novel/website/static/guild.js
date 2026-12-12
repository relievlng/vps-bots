(() => {
  const app = document.getElementById("app");
  const GID = app.dataset.guild;
  const BASE = `/api/servers/${GID}`;
  const PRESETS = ["5865F2", "57F287", "FEE75C", "EB459E", "ED4245", "1ABC9C", "E67E22", "9B59B6", "FFFFFF", "2B2D31"];
  let meta = null, saved = {}, draft = {}, types = [], editingType = null;

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const fieldEls = name => $$(`[data-field="${name}"]`);
  const current = name => (name in draft ? draft[name] : saved[name]);
  const hex = n => "#" + Number(n || 0).toString(16).padStart(6, "0");

  // ─── Routing ────────────────────────────────────────────
  // #section or #section/arg (e.g. #ticket/12). Ticket staff who aren't admins only get the inbox sections.
  const ADMIN = app.dataset.admin === "1";
  const ACTIVE = app.dataset.active === "1";
  const HOME = ADMIN ? (ACTIVE ? "overview" : "subscription") : "inbox";
  const PARENT = { ticket: "inbox", member: "members" };
  function route() {
    const [name, arg] = (location.hash.slice(1) || HOME).split("/");
    const target = $(`[data-section="${name}"]`) ? name : HOME;
    $$("[data-section]").forEach(s => (s.hidden = s.dataset.section !== target));
    $$("[data-nav]").forEach(a => a.classList.toggle("active", a.dataset.nav === (PARENT[target] || target)));
    window.scrollTo({ top: 0 });
    dispatchEvent(new CustomEvent("route", { detail: { name: target, arg } }));
  }
  addEventListener("hashchange", route);
  const sideHead = m => {
    $("#side-server").innerHTML = `${serverIcon(m, "sm")}<div><b>${esc(m.name)}</b><small>${(m.member_count || 0).toLocaleString()} members</small></div>`;
    document.title = `${m.name} · Novel`;
  };
  // Wait until inbox.js has loaded so it sees the first route event too
  const firstRoute = () => (document.readyState === "loading" ? addEventListener("DOMContentLoaded", route) : route());
  if (!ADMIN) {  // ticket staff: none of the settings sections exist on their page
    firstRoute();
    api("GET", `${BASE}/summary`).then(d => sideHead(d.meta)).catch(err => toast(err.message, false));
    return;
  }

  // ─── Subscription ────────────────────────────────────────
  const dayFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
  const rel = ts => {
    const d = Math.round((ts * 1000 - Date.now()) / 86400000);
    if (d > 1) return `in ${d} days`;
    if (d === 1) return "tomorrow";
    const h = Math.round((ts * 1000 - Date.now()) / 3600000);
    return h > 0 ? `in ${h} hour${h === 1 ? "" : "s"}` : "very soon";
  };
  $$("[data-ts]").forEach(el => { if (Number(el.dataset.ts)) el.textContent = dayFmt.format(new Date(el.dataset.ts * 1000)); });
  $$("[data-rel]").forEach(el => { if (Number(el.dataset.rel)) el.textContent = rel(Number(el.dataset.rel)); });
  $("#redeem-form")?.addEventListener("submit", async e => {
    e.preventDefault();
    const btn = e.submitter || $("#redeem-form button");
    btn.disabled = true;
    try {
      const r = await api("POST", `${BASE}/redeem`, { code: $("#redeem-code").value });
      toast(r.message);
      setTimeout(() => { location.hash = "#subscription"; location.reload(); }, 900);
    } catch (err) { toast(err.message, false); btn.disabled = false; }
  });
  let plan = null;
  const SECTION_FEATURE = { verification: "verification", alts: "alt_detection", security: "security_log", tickets: "tickets",
                            types: "tickets", moderation: "moderation", welcome: "welcome", profile: "bot_profile",
                            antispam: "anti_spam", antiraid: "anti_raid", trust: "trust" };

  // ─── Options for selects ─────────────────────────────────
  function options(source) {
    if (source === "channels") {
      const groups = new Map();
      for (const c of meta.text_channels) {
        const key = c.category || "";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(`<option value="${c.id}">#${esc(c.name)}${c.can_send ? "" : " (no access)"}</option>`);
      }
      return [...groups].map(([cat, opts]) => cat ? `<optgroup label="${esc(cat)}">${opts.join("")}</optgroup>` : opts.join("")).join("");
    }
    if (source === "categories") return meta.categories.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
    const roles = source === "assignable" ? meta.roles.filter(r => r.assignable) : meta.roles.filter(r => !r.managed);
    return roles.map(r => `<option value="${r.id}">@${esc(r.name)}</option>`).join("");
  }
  function fillSelects() {
    $$("select[data-source]").forEach(el => {
      el.innerHTML = `<option value="">${esc(el.dataset.empty || "None")}</option>` + options(el.dataset.source);
    });
  }

  // ─── Reading / writing controls ──────────────────────────
  function setControl(el, v) {
    if (el.type === "checkbox") el.checked = !!Number(v);
    else if (el.type === "radio") el.checked = el.value === v;
    else if (el.dataset.type === "color") el.value = hex(v);
    else {
      el.value = v ?? "";
      // A saved channel/role that was deleted in Discord: show it rather than silently showing "None"
      if (el.tagName === "SELECT" && v && el.value !== String(v)) {
        el.insertAdjacentHTML("beforeend", `<option value="${esc(v)}">Deleted (${esc(v)})</option>`);
        el.value = v;
      }
    }
  }
  function readControl(el) {
    if (el.type === "checkbox") return el.checked ? 1 : 0;
    if (el.dataset.type === "color") return parseInt(el.value.slice(1), 16);
    if (el.type === "number") return el.value === "" ? null : Number(el.value);
    return el.value === "" ? null : el.value;
  }
  function applyAll(values) {
    for (const [name, v] of Object.entries(values)) fieldEls(name).forEach(el => setControl(el, v));
  }
  const same = (a, b) => String(a ?? "") === String(b ?? "");

  function onChange(e) {
    const el = e.target.closest("[data-field]");
    if (!el || (el.type === "radio" && !el.checked)) return;
    const name = el.dataset.field, value = readControl(el);
    if (same(value, saved[name])) delete draft[name];
    else draft[name] = value;
    if (name === "embed_color") renderSwatches();
    updateBar();
    renderPreviews();
  }
  document.addEventListener("input", onChange);
  document.addEventListener("change", onChange);

  // Placeholder chips insert text at the cursor
  document.addEventListener("click", e => {
    const tag = e.target.closest("[data-insert]");
    if (!tag) return;
    const el = fieldEls(tag.dataset.insert)[0];
    const s = el.selectionStart ?? el.value.length, end = el.selectionEnd ?? el.value.length;
    el.value = el.value.slice(0, s) + tag.textContent + el.value.slice(end);
    el.focus();
    el.selectionStart = el.selectionEnd = s + tag.textContent.length;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // ─── Save bar ────────────────────────────────────────────
  const bar = $("#savebar");
  const dirty = () => Object.keys(draft).length > 0;
  function updateBar() { bar.classList.toggle("show", dirty()); }
  function nudge() { bar.classList.remove("shake"); void bar.offsetWidth; bar.classList.add("shake"); }

  $("#reset").onclick = () => { draft = {}; applyAll(saved); renderSwatches(); updateBar(); renderPreviews(); };
  $("#save").onclick = async () => {
    const btn = $("#save");
    btn.disabled = true; btn.textContent = "Saving…";
    try {
      const res = await api("PATCH", `${BASE}/settings`, draft);
      saved = res.settings; draft = {};
      applyAll(saved); updateBar(); renderPreviews(); renderOverview();
      toast("Settings saved");
    } catch (err) {
      toast(err.message, false);
    } finally {
      btn.disabled = false; btn.textContent = "Save changes";
    }
  };
  addEventListener("beforeunload", e => { if (dirty()) { e.preventDefault(); e.returnValue = ""; } });
  addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && dirty()) { e.preventDefault(); $("#save").click(); }
  });

  // ─── Appearance swatches ─────────────────────────────────
  function renderSwatches() {
    const cur = hex(current("embed_color")).slice(1).toUpperCase();
    $("#swatches").innerHTML = PRESETS.map(c =>
      `<button type="button" class="swatch ${c === cur ? "active" : ""}" style="background:#${c}" data-color="${c}" title="#${c}"></button>`).join("");
  }
  $("#swatches").addEventListener("click", e => {
    const sw = e.target.closest("[data-color]");
    if (!sw) return;
    const el = fieldEls("embed_color")[0];
    el.value = "#" + sw.dataset.color.toLowerCase();
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // ─── Previews ────────────────────────────────────────────
  function md(text) {
    return esc(text).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\*(.+?)\*/g, "<i>$1</i>");
  }
  function message(embed, extra = "", content = "") {
    return `<img class="bot-av" src="${esc(meta.bot.avatar)}" alt="">
      <div style="min-width:0;flex:1"><div class="who">${esc(meta.bot.name)} <span class="bot-tag">APP</span></div>
      ${content ? `<div style="color:#dbdee1">${content}</div>` : ""}
      <div class="embed" style="border-left-color:${hex(current("embed_color"))}">${embed}</div>${extra}</div>`;
  }
  function renderPreviews() {
    if (!meta) return;
    const set = (k, html) => { const el = $(`[data-preview="${k}"]`); if (el) el.innerHTML = html; };
    set("appearance", message(`<div class="embed-title">Looking good</div><div class="embed-desc">This is how messages from Novel will look in ${esc(meta.name)}.</div>`));
    set("verify", message(
      `<div class="embed-title">${esc(current("verify_panel_title") || "Verification required")}</div>
       <div class="embed-desc">${md(current("verify_panel_desc") || `Welcome to **${meta.name}**!\nPress the button below to verify and unlock the server.`)}</div>`,
      `<span class="d-btn">✅ Verify</span>`));
    const sample = (current("welcome_message") || "Welcome to **{server}**, {mention}!")
      .replaceAll("{mention}", "@NewMember").replaceAll("{user}", "NewMember")
      .replaceAll("{server}", meta.name).replaceAll("{count}", (meta.member_count || 0).toLocaleString());
    set("welcome", current("welcome_enabled") ? message(`<div class="embed-desc">${md(sample)}</div>`, "", `<span style="color:#c9cdfb;background:rgba(88,101,242,.3);border-radius:3px;padding:0 2px">@NewMember</span>`)
      : `<div class="faint" style="padding:6px 0">Welcome messages are turned off.</div>`);
    const fields = types.map(t => `<div class="embed-field"><b>${esc(t.emoji)} ${esc(t.name)}</b>${esc(t.description || "")}</div>`).join("");
    set("panel", message(
      `<div class="embed-title">${esc(current("panel_title") || "Need help?")}</div>
       <div class="embed-desc">${md(current("panel_description") || "Pick a ticket type below and we'll be right with you.")}</div>${fields}`,
      `<div class="d-select"><span>Choose a ticket type…</span><span>⌄</span></div>`));
    const fmt = (current("ticket_name_format") || "ticket-{number}").toLowerCase()
      .replaceAll("{number}", "0042").replaceAll("{username}", "wumpus").replaceAll("{type}", (types[0]?.name || "general").toLowerCase());
    $("#name-preview").textContent = "#" + fmt.replace(/\s+/g, "-");
    const steps = [];
    const n = k => Number(current(k) || 0);
    if (n("warn_timeout_at")) steps.push([n("warn_timeout_at"), `Timeout for ${n("warn_timeout_minutes") || 60} min`]);
    if (n("warn_kick_at")) steps.push([n("warn_kick_at"), "Kick"]);
    if (n("warn_ban_at")) steps.push([n("warn_ban_at"), "Ban"]);
    steps.sort((a, b) => a[0] - b[0]);
    $("#ladder").innerHTML = `<div class="preview-label">Escalation</div>` + (steps.length
      ? `<div style="display:flex;gap:8px;flex-wrap:wrap">${steps.map(([c, a]) => `<span class="pill"><b>${c}</b>&nbsp;warnings → ${a}</span>`).join("")}</div>`
      : `<div class="faint">No automatic punishments.</div>`);

    // Verification: web link
    const web = current("verify_method") === "web";
    $("#web-link-row").hidden = !web;
    const url = `${app.dataset.site || location.origin}/verify/${GID}`;
    $("#web-link").href = url; $("#web-link").textContent = url.replace(/^https?:\/\//, "");

    // Tickets: website mode doesn't use a channel category
    const webTickets = current("ticket_mode") === "web";
    $("#support-link-row").hidden = !webTickets;
    $("#ticket-category-row").hidden = webTickets;
    const supportUrl = `${app.dataset.site || location.origin}/support/${GID}`;
    $("#support-link").href = supportUrl; $("#support-link").textContent = supportUrl.replace(/^https?:\/\//, "");

    // Alt detection warnings
    let warn = "";
    const on = Number(current("alt_detection"));
    const reportTo = current("alt_log_channel") || current("mod_log_channel");
    if (on && !reportTo) warn = current("alt_action") === "review"
      ? "Review mode needs a report channel. Otherwise held members wait with no one able to approve them."
      : "No report channel set, so nobody will see alt reports. Pick one here or set a mod log channel.";
    else if (on && !web) warn = "Tip: switch verification to Web to also catch alts on the same network.";
    $("#alt-warn").hidden = !warn;
    $("#alt-warn").classList.toggle("info", !!warn && !!reportTo);
    $("#alt-warn span").textContent = warn;
  }

  // ─── Alt reports ─────────────────────────────────────────
  const STATUS = {
    joined: ["Suspicious join", "warn"], flagged: ["Verified (flagged)", "warn"], pending: ["Awaiting review", "warn"],
    blocked: ["Blocked", "bad"], approved: ["Approved", "ok"], kicked: ["Kicked", "bad"], banned: ["Banned", "bad"],
  };
  const ago = ts => {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  };
  async function loadReports() {
    const box = $("#alt-reports");
    try {
      const rows = await api("GET", `${BASE}/alts`);
      box.innerHTML = rows.length ? rows.map(r => {
        const [label, kind] = STATUS[r.status] || [r.status, "warn"];
        const reasons = JSON.parse(r.reasons || "[]").map(x => esc(x.replace(/^\+\d+ /, "").replace(/\*\*/g, "").replace(/<@\d+>/g, "a member")));
        return `<div class="type-row report">
          <img class="report-av" src="${esc(r.avatar || "https://cdn.discordapp.com/embed/avatars/0.png")}" alt="">
          <div class="grow"><b>${esc(r.username)}</b> <span class="faint" style="font-size:12px">${ago(r.ts)}${r.in_server ? "" : " · left"}</span>
            <small>${reasons.join(" · ") || "-"}</small></div>
          <span class="score ${r.score >= Number(saved.alt_threshold || 50) ? "hi" : ""}">${r.score}</span>
          <span class="status ${kind}">${label}</span>
        </div>`;
      }).join("") : `<div class="empty" style="padding:28px">No alt reports yet. Suspicious members will show up here.</div>`;
    } catch (err) {
      box.innerHTML = `<div class="empty" style="padding:28px">${esc(err.message)}</div>`;
    }
  }
  $("#alts-refresh").onclick = loadReports;

  // ─── Overview ────────────────────────────────────────────
  function renderOverview(stats) {
    if (stats) {
      $("#st-members").textContent = (meta.member_count || 0).toLocaleString();
      $("#st-verified").textContent = stats.verified.toLocaleString();
      $("#st-open").textContent = stats.open.toLocaleString();
      $("#st-closed").textContent = stats.closed.toLocaleString();
    }
    const s = saved;
    const items = [
      ["Verification", s.verify_channel && s.verified_role, "Pick a verify channel and role, then post the panel.", "verification"],
      ["Alt detection", Number(s.alt_detection) && (s.alt_log_channel || s.mod_log_channel), "Turn it on and choose where reports go.", "alts"],
      ["Security log", s.security_log_channel, "Log joins, leaves and raids to a private staff channel.", "security"],
      ["Tickets", (s.ticket_mode === "web" || s.ticket_category) && s.support_role, "Choose a ticket category and support role.", "tickets"],
      ["Ticket types", types.length > 0, "Add a few types so members can pick the right team.", "types"],
      ["Mod log", s.mod_log_channel, "Choose where moderation actions are logged.", "moderation"],
      ["Welcome message", Number(s.welcome_enabled) && s.welcome_channel, "Optional. Greets new members.", "welcome"],
    ];
    $("#checklist").innerHTML = items.map(([title, ok, help, link]) => {
      if (plan && !plan.features[SECTION_FEATURE[link]]) return `
      <div class="check">
        ${icon("lock")}
        <div class="grow"><b>${title}</b><small>Not included in this server's plan.</small></div>
        <a class="btn ghost xs" href="#subscription">Unlock</a>
      </div>`;
      return `
      <div class="check">
        <span class="dot ${ok ? "on" : "warn"}"></span>
        <div class="grow"><b>${title}</b><small>${ok ? "Configured" : help}</small></div>
        <a class="btn ${ok ? "ghost" : ""} xs" href="#${link}">${ok ? "Edit" : "Set up"}</a>
      </div>`;
    }).join("");
  }

  // ─── Ticket types ────────────────────────────────────────
  const roleName = id => meta.roles.find(r => r.id === id)?.name;
  function renderTypes() {
    $("#types").innerHTML = types.length ? types.map(t => `
      <div class="type-row">
        <div class="type-emoji">${esc(t.emoji)}</div>
        <div class="grow"><b>${esc(t.name)}</b><small>${esc(t.description || "No description")}${t.support_role ? ` · @${esc(roleName(t.support_role) || "deleted role")}` : ""}</small></div>
        <button class="icon-btn" data-edit="${t.id}" title="Edit">${icon("edit")}</button>
        <button class="icon-btn danger" data-del="${t.id}" title="Delete">${icon("trash")}</button>
      </div>`).join("")
      : `<div class="empty" style="padding:28px">No ticket types yet. Members will see a single "General support" option.</div>`;
    renderPreviews();
  }
  async function reloadTypes() {
    const d = await api("GET", BASE);
    types = d.types;
    renderTypes(); renderOverview();
  }
  const form = $("#type-form");
  const F = n => form.elements.namedItem(n);
  function resetForm() {
    form.reset(); editingType = null;
    $("#type-submit").innerHTML = icon("plus") + "Add";
    $("#type-cancel").hidden = true;
  }
  $("#type-cancel").onclick = resetForm;
  form.addEventListener("submit", async e => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    try {
      if (editingType) await api("PUT", `${BASE}/types/${editingType}`, body);
      else await api("POST", `${BASE}/types`, body);
      toast(editingType ? "Ticket type updated" : "Ticket type added");
      resetForm(); await reloadTypes();
    } catch (err) { toast(err.message, false); }
  });
  $("#types").addEventListener("click", async e => {
    const edit = e.target.closest("[data-edit]"), del = e.target.closest("[data-del]");
    if (edit) {
      const t = types.find(x => String(x.id) === edit.dataset.edit);
      editingType = t.id;
      F("emoji").value = t.emoji; F("name").value = t.name;
      F("description").value = t.description || ""; F("support_role").value = t.support_role || "";
      $("#type-submit").innerHTML = icon("check") + "Save";
      $("#type-cancel").hidden = false;
      F("name").focus();
    }
    if (del) {
      const t = types.find(x => String(x.id) === del.dataset.del);
      if (!confirm(`Delete the “${t.name}” ticket type?`)) return;
      try { await api("DELETE", `${BASE}/types/${t.id}`); toast("Ticket type deleted"); await reloadTypes(); }
      catch (err) { toast(err.message, false); }
    }
  });

  // ─── Posting panels ──────────────────────────────────────
  document.addEventListener("click", async e => {
    const btn = e.target.closest("[data-panel]");
    if (!btn) return;
    if (dirty()) { toast("Save your changes first. Panels use saved settings.", false); nudge(); return; }
    const kind = btn.dataset.panel;
    const body = kind === "tickets" ? { channel_id: $("#panel-channel").value } : undefined;
    if (kind === "tickets" && !body.channel_id) { toast("Choose a channel to post the panel in.", false); return; }
    btn.disabled = true;
    try {
      const r = await api("POST", `${BASE}/panels/${kind}`, body);
      toast(`Panel posted in #${r.channel}`);
    } catch (err) { toast(err.message, false); }
    finally { btn.disabled = false; }
  });

  // ─── Bot profile ─────────────────────────────────────────
  // Saved straight to Discord with its own button (not the save bar). The bio always ends with the credit line.
  let bp = null, bpAvatar;  // bpAvatar: undefined = unchanged, null = back to normal, "data:..." = new image
  const bpDirty = () => bp && (bpAvatar !== undefined || $("#bp-nick").value.trim() !== (bp.nick || "") ||
                               $("#bp-bio").value.trim() !== (bp.bio || ""));
  function bpRender() {
    const nick = $("#bp-nick").value.trim(), bio = $("#bp-bio").value.trim();
    $("#bp-av").src = bpAvatar === null ? bp.default_avatar : (bpAvatar || bp.avatar);
    $("#bp-name").textContent = nick || bp.username;
    $("#bp-user").textContent = bp.username;
    $("#bp-bio-preview").textContent = bio ? `${bio}\n\n${bp.credit}` : bp.credit;
    $("#bp-count").textContent = `${bio.length}/${bp.bio_max}`;
    $("#bp-avatar-reset").hidden = !(bpAvatar || (bp.custom_avatar && bpAvatar !== null));
    $("#bp-save").disabled = !bpDirty();
  }
  function bpFill(p) {
    bp = p; bpAvatar = undefined;
    $("#bp-nick").value = p.nick || ""; $("#bp-nick").placeholder = p.username;
    $("#bp-bio").value = p.bio || ""; $("#bp-bio").maxLength = p.bio_max;
    $("#bp-credit-text").textContent = p.credit;
    bpRender();
  }
  async function bpLoad() {
    if (bp || !plan?.features.bot_profile) return;
    try { bpFill(await api("GET", `${BASE}/profile`)); } catch (err) { toast(err.message, false); }
  }
  $("#bp-nick").addEventListener("input", () => bp && bpRender());
  $("#bp-bio").addEventListener("input", () => bp && bpRender());
  $("#bp-file").addEventListener("change", e => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type)) return toast("Use a PNG, JPEG, GIF or WebP image.", false);
    if (f.size > 8 * 1024 * 1024) return toast("Images can be up to 8 MB.", false);
    const r = new FileReader();
    r.onload = () => { bpAvatar = r.result; bpRender(); };
    r.readAsDataURL(f);
  });
  $("#bp-avatar-reset").onclick = () => { bpAvatar = bp.custom_avatar ? null : undefined; bpRender(); };
  $("#bp-save").onclick = async () => {
    const btn = $("#bp-save"), body = {};
    const nick = $("#bp-nick").value.trim(), bio = $("#bp-bio").value.trim();
    if (nick !== (bp.nick || "")) body.nick = nick || null;
    if (bio !== (bp.bio || "")) body.bio = bio || null;
    if (bpAvatar !== undefined) body.avatar = bpAvatar;
    btn.disabled = true; btn.textContent = "Saving…";
    try { bpFill(await api("POST", `${BASE}/profile`, body)); toast("Profile updated in Discord"); }
    catch (err) { toast(err.message, false); btn.disabled = false; }
    finally { btn.textContent = "Save profile"; }
  };
  $("#bp-reset").onclick = async () => {
    if (!confirm("Put Novel's name, avatar and bio in this server back to normal?")) return;
    try { bpFill(await api("POST", `${BASE}/profile`, { reset: true })); toast("Profile reset"); }
    catch (err) { toast(err.message, false); }
  };

  // ─── Raid mode ───────────────────────────────────────────
  let raidUntil = null;
  function raidRender() {
    const on = raidUntil && raidUntil * 1000 > Date.now();
    const time = on ? new Date(raidUntil * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    $("#raid-badge").className = `status ${on ? "bad" : "muted"}`;
    $("#raid-badge").textContent = on ? "On" : "Off";
    $("#raid-text").textContent = on ? `Raid mode is on until ${time}.` : "Raid mode is off. It starts by itself when a raid is detected.";
    $("#raid-toggle").textContent = on ? "End raid mode" : "Start raid mode";
    $("#raid-toggle").className = `btn ${on ? "" : "ghost "}sm`;
    $("#raid-toggle").dataset.on = on ? "1" : "";
  }
  $("#raid-toggle").onclick = async () => {
    const btn = $("#raid-toggle"), on = btn.dataset.on === "1";
    if (!on && !confirm("Start raid mode now? Novel will act on everyone who joins, as set below.")) return;
    btn.disabled = true;
    try { raidUntil = (await api("POST", `${BASE}/raid`, { on: !on })).raid_until; raidRender(); toast(on ? "Raid mode ended" : "Raid mode is on"); }
    catch (err) { toast(err.message, false); }
    finally { btn.disabled = false; }
  };

  // ─── Trust lookups ───────────────────────────────────────
  $("#tr-form").addEventListener("submit", async e => {
    e.preventDefault();
    const id = $("#tr-id").value.replace(/\D/g, "");
    if (id.length < 15) return toast("Paste a Discord user ID (right-click someone, Copy User ID).", false);
    const out = $("#tr-result");
    out.innerHTML = `<div class="skeleton" style="height:160px;margin-top:14px"></div>`;
    try { out.innerHTML = trustCard(await api("GET", `${BASE}/trust/${id}`), { who: true }); }
    catch (err) { out.innerHTML = ""; toast(err.message, false); }
  });

  // ─── FiveM (the novel_staff resource) ────────────────────
  let fm = null, fmShown = false;
  const fmCfg = (key = fm.key) => `ensure novel_staff\nset novel_guild_id    "${fm.guild_id}"\nset novel_resource_key "${key}"\nset novel_endpoint    "${fm.endpoint}"`;
  function fmRender() {
    const st = $("#fm-status");
    st.className = `status ${fm.connected ? "ok" : "muted"}`;
    st.textContent = fm.connected ? "Connected" : "Not connected";
    $("#fm-detail").textContent = fm.connected
      ? `${fm.online} player${fm.online === 1 ? "" : "s"} online now. ${fm.players_seen.toLocaleString()} player${fm.players_seen === 1 ? "" : "s"} seen so far.`
      : fm.last_report ? `Last heard from ${ago(fm.last_report)}. Check the resource is started and server.cfg has the lines below.`
      : "Not set up yet. Follow the steps below.";
    $("#fm-cfg").textContent = fmCfg(fmShown ? fm.key : "•".repeat(24));
    $("#fm-show").textContent = fmShown ? "Hide key" : "Show key";
  }
  async function fmLoad() {
    try { fm = await api("GET", `${BASE}/fivem`); fmRender(); } catch (err) { toast(err.message, false); }
  }
  $("#fm-show").addEventListener("click", () => { if (fm) { fmShown = !fmShown; fmRender(); } });
  $("#fm-copy").addEventListener("click", async () => {
    if (!fm) return;
    try { await navigator.clipboard.writeText(fmCfg()); toast("Copied. Paste it into server.cfg"); } catch { toast("Couldn't copy", false); }
  });
  $("#fm-regen").addEventListener("click", async () => {
    if (!confirm("Make a new key? The old one stops working straight away, so server.cfg needs the new one.")) return;
    try { fm = await api("POST", `${BASE}/fivem/key`, {}); fmShown = true; fmRender(); toast("New key made. Update server.cfg"); }
    catch (err) { toast(err.message, false); }
  });

  addEventListener("route", ({ detail: { name } }) => {
    if (name === "fivem") fmLoad();
    if (name === "profile") bpLoad();
    if (name === "antiraid") raidRender();
  });

  // ─── Boot ────────────────────────────────────────────────
  firstRoute();
  (async () => {
    try {
      const d = await api("GET", BASE);
      meta = d.meta; saved = d.settings; types = d.types; plan = d.plan; raidUntil = meta.raid_until;
      sideHead(meta);
      raidRender();
      if (location.hash === "#profile") bpLoad();
      fillSelects();
      applyAll(saved);
      renderSwatches(); renderTypes(); renderOverview(d.stats); renderPreviews();
      if (plan.features.alt_detection) loadReports();
      else $("#alt-reports").innerHTML = `<div class="empty" style="padding:28px">Alt reports are part of Novel Pro.</div>`;
    } catch (err) {
      $(".main").innerHTML = `<div class="card error-box"><h1 style="font-size:40px">Couldn't load settings</h1><p>${esc(err.message)}</p><a class="btn" href="/servers">Back to servers</a></div>`;
    }
  })();
})();
