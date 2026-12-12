// Ticket inbox, single ticket view, members and member profile. Used by admins and ticket staff.
(() => {
  const app = document.getElementById("app");
  const GID = app.dataset.guild;
  const BASE = `/api/servers/${GID}`;
  const PERMS = JSON.parse(app.dataset.perms || "{}");
  const $ = (s, el = document) => el.querySelector(s);

  const STATUS = { open: ["Needs reply", "warn"], pending: ["Waiting on member", "info"], closed: ["Closed", "muted"] };
  const PRIORITY = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
  const EVENT = { join: "Joined", leave: "Left", ban: "Banned", unban: "Unbanned", nick: "Changed nickname",
    profile: "Changed profile", raid: "Raid alert", spam: "Caught by anti-spam", raid_removed: "Removed during a raid",
    trust_removed: "Removed for a low trust score" };
  const statusPill = s => `<span class="status ${STATUS[s][1]}">${STATUS[s][0]}</span>`;
  const prio = p => `<span class="prio ${p}"><span class="prio-dot"></span>${PRIORITY[p]}</span>`;
  const num = n => `#${String(n).padStart(4, "0")}`;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  // ─── Confirm / reason dialog ─────────────────────────────
  function ask({ title, text = "", reason = "Reason (optional)", needReason = false, minutes = false, ok = "Confirm", danger = false }) {
    const modal = $("#modal"), input = $("#modal-reason");
    $("#modal-title").textContent = title;
    $("#modal-text").textContent = text;
    $("#modal-text").hidden = !text;
    $("#modal-minutes").hidden = !minutes;
    input.hidden = reason === null;
    input.placeholder = reason || "";
    input.value = "";
    input.required = needReason;
    $("#modal-ok").textContent = ok;
    $("#modal-ok").className = `btn sm ${danger ? "danger" : ""}`;
    modal.hidden = false;
    setTimeout(() => (reason === null ? $("#modal-ok") : input).focus(), 30);
    return new Promise(resolve => {
      const done = value => { modal.hidden = true; $("#modal-form").onsubmit = null; resolve(value); };
      $("#modal-form").onsubmit = e => {
        e.preventDefault();
        done({ reason: input.value.trim(), minutes: +($("#modal-form").querySelector("input[name=minutes]:checked")?.value || 60) });
      };
      $("#modal-cancel").onclick = () => done(null);
      modal.onclick = e => { if (e.target === modal) done(null); };
      modal.onkeydown = e => { if (e.key === "Escape") done(null); };
    });
  }

  // ═══ Inbox ═══════════════════════════════════════════════
  let inbox = { page: 0, rows: [], loading: false, timer: null };
  const filter = () => document.querySelector("#inbox-filter input:checked").value;

  async function loadInbox(append = false) {
    if (inbox.loading) return;
    inbox.loading = true;
    if (!append) inbox.page = 0;
    const params = new URLSearchParams({ status: filter(), q: $("#inbox-q").value.trim(), page: inbox.page });
    try {
      const d = await api("GET", `${BASE}/tickets?${params}`);
      inbox.rows = append ? inbox.rows.concat(d.tickets) : d.tickets;
      renderInbox(d);
    } catch (e) { $("#inbox-list").innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
    finally { inbox.loading = false; }
  }

  function renderInbox(d) {
    const c = d.counts;
    $("#inbox-stats").innerHTML = [
      [c.open, "Need a reply", "warn"], [c.pending, "Waiting on member", ""], [c.mine, "Claimed by you", ""],
      [c.ratings ? c.rating.toFixed(1) + " / 5" : "-", c.ratings ? `Rating (${plural(c.ratings, "review")})` : "No ratings yet", ""],
    ].map(([v, l, k]) => `<div class="card mini-stat ${k}"><b>${typeof v === "number" ? v.toLocaleString() : v}</b><span>${l}</span></div>`).join("");
    const badge = $("#inbox-badge");
    badge.hidden = !c.open; badge.textContent = c.open;

    $("#inbox-list").innerHTML = inbox.rows.length ? inbox.rows.map(t => `
      <a class="t-row ${t.status === "open" ? "unread" : ""}" href="#ticket/${t.id}">
        <img class="t-av" src="${esc(t.creator_avatar || AVATAR0)}" alt="">
        <div class="t-main">
          <div class="t-title"><span class="t-num">${num(t.ticket_number)}</span><b>${esc(t.subject || "No subject")}</b></div>
          <div class="t-sub">${esc(t.creator_name || t.creator_username || t.creator_id)} · ${esc(t.category_emoji || "")} ${esc(t.category_name || "General")}
            ${t.channel_id ? "" : `<span class="where">Website</span>`}</div>
          ${t.last_message ? `<div class="t-last">${esc(t.last_message.replace(/\*\*/g, ""))}</div>` : ""}
        </div>
        <div class="t-meta">
          <div class="t-tags">${t.priority !== "normal" ? prio(t.priority) : ""}${statusPill(t.status)}</div>
          <small>${t.assigned_name ? `Claimed by ${esc(t.assigned_name)} · ` : ""}${ago(t.updated_at)}</small>
        </div>
      </a>`).join("")
      : `<div class="empty">${filter() === "closed" ? "No closed tickets yet." : filter() === "mine" ? "You haven't claimed any open tickets." : "All caught up. No tickets here."}</div>`;
    $("#inbox-more").hidden = !d.more;
  }

  document.querySelector("#inbox-filter").addEventListener("change", () => loadInbox());
  let qTimer;
  $("#inbox-q").addEventListener("input", () => { clearTimeout(qTimer); qTimer = setTimeout(() => loadInbox(), 300); });
  $("#inbox-more button").onclick = () => { inbox.page++; loadInbox(true); };

  // ═══ One ticket ══════════════════════════════════════════
  let chat = null, current = null;

  // ── FiveM: who they are in game (from the novel_staff resource, utils/fivem_players.py) ──
  const played = s => !s ? "Not yet" : s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min`;
  const AC = { electron: "Electron AC", waveshield: "WaveShield", reaper: "Reaper AC", fiveguard: "FiveGuard" };
  function fivemCard(f, wide = false) {
    if (!f) return "";
    const a = f.accounts[0], on = f.online;
    const status = on ? `<span class="status ok">In game · ID ${esc(on.id)}</span>`
      : a ? `<span class="status muted">Last seen ${ago(a.last_seen)}</span>` : "";
    const head = wide ? `<div class="panel-head row-between"><h2>In game</h2>${status}</div>` : `<h3>In game ${status}</h3>`;
    if (!a && !on) return `<div class="card ${wide ? "panel" : "side-card"}" ${wide ? 'style="grid-column:1/-1"' : ""}>${head}
      <p class="p-empty ${wide ? "fm-empty" : ""}">No FiveM account found for them yet. It shows up here once they join your FiveM server with Discord open.</p></div>`;
    const ids = a ? a.ids.map(i => `
      <div class="id-row"><span class="id-kind">${esc(i.label)}</span>
        <code title="${esc(i.value)}">${esc(i.value.slice(i.kind.length + 1))}</code>
        ${i.url ? `<a class="icon-btn xs" href="${esc(i.url)}" target="_blank" rel="noopener" title="Open profile">${icon("ext")}</a>` : ""}
        <button class="icon-btn xs" data-copy="${esc(i.value)}" title="Copy">${icon("copy")}</button></div>`).join("") : "";
    const activeBans = f.bans.filter(b => b.active), oldBans = f.bans.length - activeBans.length;
    const body = `
      <dl class="kv">
        <dt>Name</dt><dd>${esc(on?.name || a?.name || "Unknown")}</dd>
        ${on ? `<dt>Ping</dt><dd>${esc(on.ping)} ms</dd>` : ""}
        ${a ? `<dt>Played</dt><dd>${played(a.playtime_s)}</dd><dt>First seen</dt><dd>${ago(a.first_seen)}</dd>
               <dt>Joins</dt><dd>${a.joins}</dd>` : ""}
      </dl>
      ${activeBans.map(b => `<div class="fm-alert">${icon("gavel")}<div><b>Banned in game</b><small>${esc(b.reason || "No reason")}${b.by ? ` · by ${esc(b.by)}` : ""} · ${ago(b.at)}${b.expires_at ? ` · ends ${new Date(b.expires_at * 1000).toLocaleDateString()}` : ""}</small></div></div>`).join("")}
      ${f.anticheats.map(x => `<div class="fm-alert">${icon("shield")}<div><b>Banned by ${esc(AC[x.source] || x.source)}</b><small>${esc(x.reason || "No reason given")} · ${ago(x.at)}</small></div></div>`).join("")}
      ${ids ? `<label class="mini-label">Identifiers</label><div class="id-list">${ids}</div>` : ""}
      ${f.actions.length || oldBans ? `<label class="mini-label">Staff actions in game</label>
        ${f.actions.map(x => `<div class="mini-row"><span><b>${esc(x.type[0].toUpperCase() + x.type.slice(1))}</b> · ${esc(x.reason || "No reason")}</span><small>${ago(x.at)}</small></div>`).join("")}
        ${oldBans ? `<div class="mini-row"><span>${oldBans} earlier ban${oldBans === 1 ? "" : "s"}, now lifted</span></div>` : ""}` : ""}
      ${f.accounts.length > 1 ? `<label class="mini-label">Other accounts</label>${f.accounts.slice(1).map(x => `<div class="mini-row"><span>${esc(x.name || "Unknown")}</span><small>${ago(x.last_seen)}</small></div>`).join("")}` : ""}`;
    return wide ? `<div class="card panel" style="grid-column:1/-1">${head}<div class="fm-wide">${body}</div></div>`
                : `<div class="card side-card fm-card">${head}${body}</div>`;
  }
  document.addEventListener("click", async e => {
    const b = e.target.closest("[data-copy]");
    if (!b) return;
    try { await navigator.clipboard.writeText(b.dataset.copy); toast("Copied"); } catch { toast("Couldn't copy", false); }
  });

  async function openTicket(id) {
    chat?.stop();
    const view = $("#ticket-view");
    view.innerHTML = `<div class="ticket-grid"><div class="skeleton" style="height:520px"></div><div class="skeleton" style="height:420px"></div></div>`;
    let d;
    try { d = await api("GET", `${BASE}/tickets/${id}`); }
    catch (e) { view.innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
    current = d;
    const t = d.ticket, u = d.creator || {}, closed = t.status === "closed";
    const mineClaim = t.assigned_to && String(t.assigned_to) === d.me;
    view.innerHTML = `
      <div class="ticket-head">
        <div>
          <div class="t-kicker">${num(t.ticket_number)} · ${esc(t.category_emoji || "")} ${esc(t.category_name || "General")} · ${t.channel_id ? "In Discord" : "On the website"}</div>
          <h1>${esc(t.subject || "No subject")}</h1>
          <div class="t-tags" style="margin-top:10px">${statusPill(t.status)}${prio(t.priority)}
            <span class="muted" style="font-size:13px">Opened ${ago(t.created_at)}</span></div>
        </div>
        <div class="ticket-head-actions">
          <a class="btn ghost sm" href="/servers/${GID}/tickets/${t.id}/transcript" target="_blank" rel="noopener">${icon("file")} Transcript</a>
          ${t.channel_id && !closed ? `<a class="btn ghost sm" href="https://discord.com/channels/${GID}/${t.channel_id}" target="_blank" rel="noopener">${icon("ext")} Open in Discord</a>` : ""}
        </div>
      </div>
      <div class="ticket-grid">
        <div class="card chat-card">
          <div class="chat" id="chat">${d.messages.length ? d.messages.map(m => bubble(m, m.staff)).join("") : `<div class="chat-empty">No messages yet.</div>`}</div>
          ${closed ? `<div class="chat-closed">${icon("lock")} Closed${t.close_reason ? `: ${esc(t.close_reason)}` : ""}${t.rating ? ` · rated ${t.rating}/5` : ""}</div>` : `
          <form class="composer" id="reply-form">
            <textarea name="content" rows="1" maxlength="4000" placeholder="${t.channel_id ? "Reply in the ticket channel as you" : "Reply to the member. They get a DM with a link"}"></textarea>
            <button class="btn sm" type="submit">${icon("send")} Send</button>
          </form>
          <div class="composer-hint">Ctrl+Enter to send</div>`}
        </div>
        <div class="ticket-side">
          <div class="card side-card">
            <a class="who" href="#member/${esc(u.id || t.creator_id)}">
              <img src="${esc(u.avatar || AVATAR0)}" alt="">
              <div><b>${esc(u.display || u.name || t.creator_id)}</b><small>${esc(u.name || "")}${u.in_server === false ? " · left the server" : ""}</small></div>
            </a>
            <dl class="kv">
              ${u.created_ts ? `<dt>Account</dt><dd>${ago(u.created_ts).replace(" ago", " old")}</dd>` : ""}
              ${u.joined_ts ? `<dt>Joined</dt><dd>${ago(u.joined_ts)}</dd>` : ""}
              ${d.member ? `<dt>Verified</dt><dd>${d.member.is_verified ? "Yes" : "No"}</dd><dt>Warnings</dt><dd>${d.member.total_warnings}</dd>` : ""}
              <dt>Claimed by</dt><dd>${d.assigned ? esc(d.assigned.display || d.assigned.name) : "Nobody"}</dd>
            </dl>
          </div>
          ${fivemCard(d.fivem)}
          ${closed ? "" : `
          <div class="card side-card">
            <h3>Actions</h3>
            <div class="side-actions">
              ${t.assigned_to ? `<button class="btn ghost sm" data-act="unclaim">${mineClaim ? "Unclaim" : "Remove claim"}</button>`
                              : `<button class="btn sm" data-act="claim">${icon("check")} Claim</button>`}
              <button class="btn danger sm" data-act="close">${icon("lock")} Close</button>
            </div>
            <label class="mini-label">Priority</label>
            <div class="segmented prio-seg">${Object.keys(PRIORITY).reverse().map(p => `
              <label><input type="radio" name="prio" value="${p}" ${p === t.priority ? "checked" : ""}><span>${PRIORITY[p]}</span></label>`).join("")}</div>
          </div>`}
          <div class="card side-card">
            <h3>Staff notes <small>only staff see these</small></h3>
            <div id="notes">${notesHtml(d.notes)}</div>
            <form id="note-form" class="note-form"><input name="content" maxlength="2000" placeholder="Add a note"><button class="icon-btn" title="Add note">${icon("plus")}</button></form>
          </div>
          ${d.history.length ? `<div class="card side-card"><h3>Their other tickets</h3>${d.history.map(h => `
            <a class="mini-row" href="#ticket/${h.id}"><span>${num(h.ticket_number)} ${esc(h.subject || "No subject")}</span>${statusPill(h.status)}</a>`).join("")}</div>` : ""}
        </div>
      </div>`;

    const box = $("#chat");
    box.scrollTop = box.scrollHeight;
    if (!closed) {
      chat = liveChat(box, `${BASE}/tickets/${t.id}/messages`, m => m.staff, status => {
        if (status !== t.status && (status === "closed" || t.status === "closed")) openTicket(t.id);
      });
      const form = $("#reply-form"), ta = form.content;
      const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(220, ta.scrollHeight) + "px"; };
      ta.addEventListener("input", grow);
      ta.addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) form.requestSubmit(); });
      form.onsubmit = async e => {
        e.preventDefault();
        const content = ta.value.trim();
        if (!content) return;
        form.querySelector("button").disabled = true;
        try {
          await api("POST", `${BASE}/tickets/${t.id}/reply`, { content });
          ta.value = ""; grow();
          await chat.now();
          box.scrollTop = box.scrollHeight;
        } catch (err) { toast(err.message, false); }
        finally { form.querySelector("button").disabled = false; ta.focus(); }
      };
      view.querySelectorAll("[data-act]").forEach(b => b.onclick = async () => {
        const a = b.dataset.act;
        if (a === "close") {
          const r = await ask({ title: `Close ${num(t.ticket_number)}?`, text: t.channel_id ? "The Discord channel is deleted and the member gets the transcript." : "The member gets a DM with the transcript.", ok: "Close ticket", danger: true });
          if (!r) return;
          if (await act("close", { reason: r.reason }, "Ticket closed")) setTimeout(() => { location.hash = "#inbox"; }, 600);
          return;
        }
        if (await act(a, {}, a === "claim" ? "You claimed this ticket" : "Claim removed")) openTicket(t.id);
      });
      view.querySelectorAll(".prio-seg input").forEach(r => r.onchange = () => act("priority", { level: r.value }, `Priority set to ${PRIORITY[r.value]}`));
    }
    $("#note-form").onsubmit = async e => {
      e.preventDefault();
      const input = e.target.content;
      if (!input.value.trim()) return;
      try {
        const r = await api("POST", `${BASE}/tickets/${t.id}/note`, { content: input.value });
        $("#notes").innerHTML = notesHtml(r.notes); input.value = "";
      } catch (err) { toast(err.message, false); }
    };
  }

  function notesHtml(notes) {
    return notes.length ? notes.map(n => `<div class="note"><div><b>${esc(n.author_name)}</b> <span class="muted">${ago(n.created_at)}</span></div>${fmtText(n.content)}</div>`).join("")
      : `<p class="p-empty" style="margin:0 0 10px">No notes yet.</p>`;
  }

  async function act(action, body = {}, done) {
    try {
      await api("POST", `${BASE}/tickets/${current.ticket.id}/${action}`, body);
      if (done) toast(done);
      return true;
    } catch (e) { toast(e.message, false); return false; }
  }

  // ═══ Members ═════════════════════════════════════════════
  let members = { page: 0, rows: [] };
  async function loadMembers(append = false) {
    if (!append) members.page = 0;
    const params = new URLSearchParams({ q: $("#members-q").value.trim(), show: document.querySelector("#members-filter input:checked").value, page: members.page });
    try {
      const d = await api("GET", `${BASE}/members?${params}`);
      members.rows = append ? members.rows.concat(d.members) : d.members;
      $("#members-stats").innerHTML = [[d.counts.total, "Members tracked"], [d.counts.verified, "Verified"], [d.counts.warned, "With warnings"]]
        .map(([v, l]) => `<div class="card mini-stat"><b>${v.toLocaleString()}</b><span>${l}</span></div>`).join("");
      $("#members-list").innerHTML = members.rows.length ? members.rows.map(m => `
        <a class="m-row" href="#member/${m.user_id}">
          <img class="t-av" src="${esc(m.avatar || AVATAR0)}" alt="">
          <div class="t-main"><b>${esc(m.display || m.username)}</b><div class="t-sub">${esc(m.username)} · ${m.user_id}</div></div>
          <div class="t-tags">
            ${m.in_server ? "" : `<span class="status muted">Left</span>`}
            ${m.timed_out ? `<span class="status warn">Timed out</span>` : ""}
            ${m.total_warnings ? `<span class="status bad">${plural(m.total_warnings, "warning")}</span>` : ""}
            ${m.ticket_count ? `<span class="status info">${plural(m.ticket_count, "ticket")}</span>` : ""}
            ${m.is_verified ? `<span class="status ok">Verified</span>` : ""}
          </div>
        </a>`).join("") : `<div class="empty">No members match.</div>`;
      $("#members-more").hidden = !d.more;
    } catch (e) { $("#members-list").innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  }
  document.querySelector("#members-filter").addEventListener("change", () => loadMembers());
  let mTimer;
  $("#members-q").addEventListener("input", () => { clearTimeout(mTimer); mTimer = setTimeout(() => loadMembers(), 300); });
  $("#members-more button").onclick = () => { members.page++; loadMembers(true); };

  // ═══ One member ══════════════════════════════════════════
  const ACTIONS = [
    // [action, label, permission, when to show, dialog]
    ["verify", "Verify", "manage_roles", d => d.user.in_server && !d.row?.is_verified, { title: "Verify this member?", reason: null }],
    ["unverify", "Remove verification", "manage_roles", d => d.row?.is_verified, { title: "Remove their verification?", reason: null }],
    ["warn", "Warn", "moderate_members", d => d.user.in_server, { title: "Warn member", needReason: true, reason: "Why are they being warned?" }],
    ["timeout", "Time out", "moderate_members", d => d.user.in_server && !d.user.timed_out, { title: "Time out member", minutes: true }],
    ["untimeout", "Remove timeout", "moderate_members", d => d.user.timed_out, { title: "Remove their timeout?", reason: null }],
    ["clearwarnings", "Clear warnings", "moderate_members", d => d.warnings.length, { title: "Clear all warnings?", reason: null, danger: true }],
    ["kick", "Kick", "kick_members", d => d.user.in_server, { title: "Kick member", danger: true }],
    ["ban", "Ban", "ban_members", d => !d.banned, { title: "Ban member", danger: true }],
    ["unban", "Unban", "ban_members", d => d.banned, { title: "Unban this user?", reason: null }],
  ];

  async function openMember(uid) {
    const view = $("#member-view");
    view.innerHTML = `<div class="skeleton" style="height:180px;margin-bottom:18px"></div><div class="skeleton" style="height:300px"></div>`;
    let d;
    try { d = await api("GET", `${BASE}/members/${uid}`); }
    catch (e) { view.innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
    const u = d.user, row = d.row || {};
    const actions = ACTIONS.filter(([, , perm, show]) => (d.perms[perm] || PERMS[perm]) && show(d));
    view.innerHTML = `
      <div class="card profile">
        <img class="profile-av" src="${esc(u.avatar || AVATAR0)}" alt="">
        <div class="grow">
          <h1>${esc(u.display || row.username || uid)}</h1>
          <div class="muted">${esc(u.name || row.username || "")} · <span class="mono">${uid}</span></div>
          <div class="t-tags" style="margin-top:12px">
            ${u.in_server ? `<span class="status ok">In server</span>` : `<span class="status muted">Not in server</span>`}
            ${d.banned ? `<span class="status bad">Banned</span>` : ""}
            ${u.timed_out ? `<span class="status warn">Timed out</span>` : ""}
            ${row.is_verified ? `<span class="status ok">Verified</span>` : ""}
            ${(u.roles || []).map(r => `<span class="role-chip"><i style="background:${r.color ? "#" + r.color.toString(16).padStart(6, "0") : "var(--faint)"}"></i>${esc(r.name)}</span>`).join("")}
          </div>
        </div>
        <dl class="kv profile-kv">
          ${u.created_ts ? `<dt>Account</dt><dd>${new Date(u.created_ts * 1000).toLocaleDateString()} (${ago(u.created_ts).replace(" ago", " old")})</dd>` : ""}
          ${u.joined_ts ? `<dt>Joined</dt><dd>${new Date(u.joined_ts * 1000).toLocaleDateString()}</dd>` : ""}
          <dt>Warnings</dt><dd>${row.total_warnings || 0}</dd>
          <dt>Tickets</dt><dd>${d.tickets.length}</dd>
        </dl>
      </div>
      ${actions.length ? `<div class="action-bar">${actions.map(([a, label, , , dlg]) => `<button class="btn ${dlg.danger || a === "kick" || a === "ban" ? "danger" : "ghost"} sm" data-mact="${a}">${label}</button>`).join("")}</div>` : ""}
      <div class="member-grid">
        <div class="card panel">
          <div class="panel-head"><h2>Warnings</h2></div>
          <div class="p-list pad">${d.warnings.length ? d.warnings.map(w => `<div><div class="grow"><b>${esc(w.reason)}</b><small>${ago(w.created_at)} · by ${esc(w.moderator || w.moderator_id)}</small></div></div>`).join("") : `<p class="p-empty">No warnings.</p>`}</div>
        </div>
        <div class="card panel">
          <div class="panel-head"><h2>Tickets</h2></div>
          <div class="p-list pad">${d.tickets.length ? d.tickets.map(t => `<div><div class="grow"><a class="link" href="#ticket/${t.id}">${num(t.ticket_number)} ${esc(t.subject || "No subject")}</a><small>${ago(t.created_at)}</small></div>${statusPill(t.status)}</div>`).join("") : `<p class="p-empty">No tickets.</p>`}</div>
        </div>
        ${fivemCard(d.fivem, true)}
        ${d.trust ? `<div class="card panel" style="grid-column:1/-1">
          <div class="panel-head"><h2>Trust score</h2><p>From bans in servers that use Novel, FiveM bans, warnings, account age and outside ban lists.</p></div>
          ${trustCard(d.trust)}
        </div>` : ""}
        <div class="card panel" style="grid-column:1/-1">
          <div class="panel-head"><h2>Activity</h2><p>Joins, leaves and profile changes, from the security log.</p></div>
          <div class="p-list pad">${d.events.length ? d.events.map(e => `<div><div class="grow"><b>${EVENT[e.kind] || esc(e.kind)}</b><small>${ago(e.created_at)}${eventText(e) ? " · " + esc(eventText(e)) : ""}</small></div></div>`).join("") : `<p class="p-empty">Nothing recorded yet.</p>`}</div>
        </div>
      </div>`;
    view.querySelectorAll("[data-mact]").forEach(b => b.onclick = async () => {
      const [a, , , , dlg] = ACTIONS.find(x => x[0] === b.dataset.mact);
      const r = await ask({ ok: b.textContent, ...dlg });
      if (!r) return;
      b.disabled = true;
      try {
        const res = await api("POST", `${BASE}/members/${uid}/${a}`, { reason: r.reason, minutes: r.minutes });
        toast(res.message || "Done");
        openMember(uid);
      } catch (e) { toast(e.message, false); b.disabled = false; }
    });
  }

  function eventText(e) {
    const x = e.detail || {};
    if (e.kind === "join") return [x.invite ? `invite ${x.invite}` : "", x.account_age_days != null ? `account ${x.account_age_days}d old` : ""].filter(Boolean).join(" · ");
    if (e.kind === "leave") return x.stayed_hours != null ? `stayed ${x.stayed_hours < 48 ? x.stayed_hours + "h" : Math.round(x.stayed_hours / 24) + "d"}` : "";
    if (e.kind === "spam") return [x.reason, x.action].filter(Boolean).join(" · ");
    if (e.kind === "raid_removed" || e.kind === "trust_removed") return x.action ? `${x.action}${x.score != null ? ` (score ${x.score})` : ""}` : "";
    if (e.kind === "nick") return `${x.old || "none"} to ${x.new || "none"}`;
    if (e.kind === "profile") return Object.entries(x).filter(([k]) => k !== "avatar").map(([k, v]) => `${k.replace("_", " ")}: ${v.old} to ${v.new}`).concat("avatar" in x ? ["new avatar"] : []).join(" · ");
    return "";
  }

  // ═══ Routing ═════════════════════════════════════════════
  addEventListener("route", ({ detail: { name, arg } }) => {
    if (name !== "ticket") chat?.stop();
    clearInterval(inbox.timer);
    if (name === "inbox") { loadInbox(); inbox.timer = setInterval(() => document.visibilityState === "visible" && !inbox.page && loadInbox(), 20000); }
    else if (name === "ticket" && arg) openTicket(arg);
    else if (name === "members") loadMembers();
    else if (name === "member" && arg) openMember(arg);
  });
  // Unread count in the sidebar even when another section is open
  api("GET", `${BASE}/tickets?status=open`).then(d => { const b = $("#inbox-badge"); b.hidden = !d.counts.open; b.textContent = d.counts.open; }).catch(() => {});
  api("GET", `${BASE}/summary`).then(d => {
    $("#inbox-mode").innerHTML = d.ticket_mode === "web" ? `${icon("globe")} Tickets happen on the website` : `${icon("msg")} Tickets happen in Discord`;
  }).catch(() => {});
})();
