const CSRF = document.querySelector('meta[name="csrf"]')?.content || "";

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF": CSRF },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

function icon(name, extra = "") {
  return `<svg class="i" ${extra}><use href="#i-${name}"/></svg>`;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toast(message, ok = true) {
  const el = document.createElement("div");
  el.className = `toast ${ok ? "ok" : "err"}`;
  el.innerHTML = icon(ok ? "check" : "alert") + `<span>${esc(message)}</span>`;
  document.getElementById("toasts").appendChild(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 300); }, ok ? 2800 : 5500);
}

const AVATAR0 = "https://cdn.discordapp.com/embed/avatars/0.png";

function ago(ts) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d ago`;
  return new Date(ts * 1000).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}
const when = ts => new Date(ts * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

// Message text: escaped, then **bold**, links and line breaks (Discord-ish)
function fmtText(s) {
  return esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener nofollow">$1</a>')
    .replace(/\n/g, "<br>");
}

// One chat message. `mine` puts it on the right.
function bubble(m, mine) {
  return `<div class="bubble-row ${mine ? "mine" : ""} ${m.staff ? "staff" : ""}" data-id="${m.id}">
    <img class="bubble-av" src="${esc(m.avatar || AVATAR0)}" alt="">
    <div class="bubble">
      <div class="bubble-head"><b>${esc(m.author)}</b>${m.staff ? `<span class="staff-tag">Staff</span>` : ""}<time title="${esc(when(m.ts))}">${ago(m.ts)}</time></div>
      <div class="bubble-body">${fmtText(m.content)}</div>
    </div>
  </div>`;
}

// Polls a messages feed and appends new ones. Returns a stop function.
function liveChat(el, feed, isMine, onStatus) {
  const last = () => Math.max(0, ...[...el.querySelectorAll("[data-id]")].map(x => +x.dataset.id));
  const tick = async () => {
    if (document.visibilityState !== "visible" || !el.isConnected) return;
    try {
      const d = await api("GET", `${feed}?after=${last()}`);
      if (d.messages.length) {
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        el.querySelector(".chat-empty")?.remove();
        el.insertAdjacentHTML("beforeend", d.messages.filter(m => !el.querySelector(`[data-id="${m.id}"]`)).map(m => bubble(m, isMine(m))).join(""));
        if (atBottom) el.scrollTop = el.scrollHeight;
      }
      onStatus?.(d.status);
    } catch { /* offline for a moment */ }
  };
  const timer = setInterval(tick, 4000);
  return { stop: () => clearInterval(timer), now: tick };
}

function serverIcon(g, cls = "") {
  return `<div class="server-icon ${cls}">${g.icon ? `<img src="${esc(g.icon)}" alt="">` : esc((g.name || "?").trim()[0] || "?")}</div>`;
}

// Trust score card (settings page lookup and the member panel). t = the bot's trust result.
function trustCard(t, opts = {}) {
  const pts = r => `<b class="${r.points < 0 ? "neg" : "pos"}">${r.points > 0 ? "+" : ""}${r.points}</b>`;
  const who = opts.who && t.name ? `<div class="tr-who"><img src="${esc(t.avatar || AVATAR0)}" alt=""><div><b>${esc(t.name)}</b><small class="mono">${esc(t.user_id)}</small></div></div>` : "";
  const outside = (t.external || []).map(o => `<div class="tr-line"><span>${esc(o.name)}: ${o.banned ? "listed" : (o.reason ? esc(o.reason) : "not listed")}${o.banned && o.reason ? ` <span class="faint">(${esc(o.reason)})</span>` : ""}</span>${o.banned ? `<span class="status bad">Listed</span>` : `<span class="status muted">Clear</span>`}</div>`).join("");
  const acWhere = a => [a.here ? "this server" : "", a.others ? `${a.others} other server${a.others === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
  const anticheats = (t.anticheats || []).map(a => `<div class="tr-line"><span>${esc(a.name)}: banned${acWhere(a) ? ` in ${acWhere(a)}` : ""}${a.global ? ", global ban list" : ""}${a.reason ? ` <span class="faint">(${esc(a.reason)})</span>` : ""}</span><span class="status bad">Banned</span></div>`).join("");
  return `
    <div class="tr-card">
      ${who}
      <div class="tr-score">
        <div class="tr-num ${t.level}">${t.score}<small>/100</small></div>
        <div class="grow">
          <span class="status ${t.level}">${esc(t.band)}</span>
          <div class="tr-bar"><i class="${t.level}" style="width:${t.score}%"></i></div>
        </div>
      </div>
      <div class="tr-lines">${t.reasons.length ? t.reasons.map(r => `<div class="tr-line"><span>${esc(r.text)}</span>${pts(r)}</div>`).join("") : `<p class="faint">Nothing on record. Clean accounts start at 75.</p>`}</div>
      ${anticheats ? `<div class="tr-sub">FiveM anticheats</div><div class="tr-lines">${anticheats}</div>` : ""}
      ${outside ? `<div class="tr-sub">Outside ban lists</div><div class="tr-lines">${outside}</div>` : ""}
      ${t.bans_elsewhere || (t.anticheats || []).some(a => a.others) ? `<p class="faint tr-note">Other servers' bans are only counted, never named.</p>` : ""}
    </div>`;
}

// ─── Dropdowns ───────────────────────────────────────────────────────────────
// Browsers draw a <select>'s open list themselves (square, system font, blue highlight), so every dropdown on the
// site gets a list drawn in the site's own style instead. The real <select> stays underneath: forms, labels and
// the pages' own code read and set it as before, and this list follows it (new options, .value = x, disabled).
(() => {
  const SEARCH_AT = 9;           // a search box once a list has this many options (channels, roles, servers)
  let open = null;               // { sel, btn, menu, items, active }

  const labelOf = sel => {
    const o = sel.options[sel.selectedIndex];
    return o ? o.textContent.trim() : (sel.dataset.empty || "");
  };
  function sync(sel) {
    const w = sel._nsel;
    if (!w) return;
    const text = labelOf(sel);
    w.label.textContent = text || " ";
    w.btn.classList.toggle("placeholder", !sel.value && !!sel.dataset.empty && text === sel.dataset.empty);
    w.btn.disabled = sel.disabled;
    if (open && open.sel === sel) build();
  }

  // .value = x and .selectedIndex = n don't fire events, so the list hears about them here
  for (const prop of ["value", "selectedIndex"]) {
    const d = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, prop);
    Object.defineProperty(HTMLSelectElement.prototype, prop, {
      configurable: true, enumerable: d.enumerable, get() { return d.get.call(this); },
      set(v) { d.set.call(this, v); if (this._nsel) sync(this); },
    });
  }

  function enhance(sel) {
    if (sel._nsel || sel.multiple || sel.size > 1 || sel.closest(".no-nsel")) return;
    const wrap = document.createElement("div");
    wrap.className = "nsel";
    if (sel.style.width) { wrap.style.width = sel.style.width; sel.style.width = ""; }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nsel-btn";
    btn.setAttribute("aria-haspopup", "listbox");
    const aria = sel.getAttribute("aria-label") || (sel.id && document.querySelector(`label[for="${CSS.escape(sel.id)}"]`)?.textContent);
    if (aria) btn.setAttribute("aria-label", aria.trim());
    const label = document.createElement("span");
    label.className = "nsel-label";
    btn.append(label);
    btn.insertAdjacentHTML("beforeend", `<svg class="nsel-caret" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>`);
    sel.parentNode.insertBefore(wrap, sel);
    wrap.append(sel, btn);
    sel.classList.add("nsel-native");
    sel.tabIndex = -1;
    sel.setAttribute("aria-hidden", "true");
    sel._nsel = { wrap, btn, label };
    btn.addEventListener("click", () => (open && open.sel === sel ? close() : show(sel)));
    btn.addEventListener("keydown", e => {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) { e.preventDefault(); show(sel); }
    });
    sel.addEventListener("change", () => sync(sel));
    new MutationObserver(() => sync(sel)).observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "label"] });
    sel.form?.addEventListener("reset", () => setTimeout(() => sync(sel)));
    sync(sel);
  }

  function build() {
    const { sel, menu } = open;
    const q = (open.search?.value || "").trim().toLowerCase();
    const list = menu.querySelector(".nsel-list");
    list.innerHTML = "";
    open.items = [];
    let group = null;
    for (const o of sel.options) {
      if (o.hidden) continue;
      const text = o.textContent.trim();
      if (q && !text.toLowerCase().includes(q)) continue;
      const g = o.parentElement.tagName === "OPTGROUP" ? o.parentElement : null;
      if (g && g !== group) {
        const h = document.createElement("div");
        h.className = "nsel-group";
        h.textContent = g.label;
        list.append(h);
      }
      group = g;
      const item = document.createElement("div");
      item.className = "nsel-opt" + (o.selected ? " selected" : "") + (o.disabled || g?.disabled ? " disabled" : "");
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", o.selected ? "true" : "false");
      item.innerHTML = `<span></span><svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>`;
      item.firstChild.textContent = text || " ";
      if (!item.classList.contains("disabled")) {
        const n = open.items.push({ o, item }) - 1;
        item.addEventListener("click", () => pick(o));
        item.addEventListener("mousemove", () => { if (open && open.active !== n) setActive(n, false); });
      }
      list.append(item);
    }
    if (!open.items.length) list.innerHTML = `<div class="nsel-none">No matches</div>`;
    setActive(Math.max(0, open.items.findIndex(x => x.o.selected)), false);
  }

  function setActive(i, scroll = true) {
    if (!open || !open.items.length) return;
    open.active = Math.max(0, Math.min(i, open.items.length - 1));
    open.items.forEach((x, n) => x.item.classList.toggle("active", n === open.active));
    if (scroll) open.items[open.active].item.scrollIntoView({ block: "nearest" });
  }

  function place() {
    const { btn, menu } = open;
    const r = btn.getBoundingClientRect();
    menu.style.minWidth = `${r.width}px`;
    menu.style.left = `${Math.min(r.left, innerWidth - menu.offsetWidth - 8)}px`;
    const below = innerHeight - r.bottom - 8, above = r.top - 8;
    const up = below < Math.min(menu.scrollHeight, 240) && above > below;
    menu.style.maxHeight = `${Math.max(140, Math.min(340, up ? above : below))}px`;
    menu.style.top = up ? "" : `${r.bottom + 6}px`;
    menu.style.bottom = up ? `${innerHeight - r.top + 6}px` : "";
  }

  function show(sel) {
    close();
    const { btn } = sel._nsel;
    if (btn.disabled) return;
    const menu = document.createElement("div");
    menu.className = "nsel-menu";
    menu.setAttribute("role", "listbox");
    const many = [...sel.options].filter(o => !o.hidden).length >= SEARCH_AT;
    menu.innerHTML = `${many ? `<input class="nsel-search" type="text" placeholder="Search" autocomplete="off" spellcheck="false">` : ""}<div class="nsel-list"></div>`;
    document.body.append(menu);
    open = { sel, btn, menu, items: [], active: 0, search: menu.querySelector(".nsel-search") };
    btn.classList.add("open");
    btn.setAttribute("aria-expanded", "true");
    build();
    place();
    open.items[open.active]?.item.scrollIntoView({ block: "nearest" });
    if (open.search) {
      open.search.addEventListener("input", () => { build(); place(); });
      open.search.focus();
    } else {
      menu.tabIndex = -1;
      menu.focus();
    }
    menu.addEventListener("keydown", onKey);
  }

  function close(refocus = false) {
    if (!open) return;
    const { btn, menu } = open;
    menu.remove();
    btn.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
    open = null;
    if (refocus) btn.focus();
  }

  function pick(o) {
    const sel = open.sel;
    close(true);
    if (sel.value === o.value && o.selected) return;
    o.selected = true;
    sync(sel);
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function onKey(e) {
    if (!open) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setActive(open.active + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(open.active - 1); }
    else if (e.key === "Home" && !open.search) { e.preventDefault(); setActive(0); }
    else if (e.key === "End" && !open.search) { e.preventDefault(); setActive(open.items.length - 1); }
    else if (e.key === "Enter") { e.preventDefault(); const x = open.items[open.active]; if (x) pick(x.o); }
    else if (e.key === "Escape") { e.preventDefault(); close(true); }
    else if (e.key === "Tab") { close(); }
    else if (!open.search && e.key.length === 1) {   // type to jump, like a normal dropdown
      const k = e.key.toLowerCase();
      const n = open.items.length;
      for (let i = 1; i <= n; i++) {
        const x = open.items[(open.active + i) % n];
        if (x.o.textContent.trim().toLowerCase().startsWith(k)) { setActive((open.active + i) % n); break; }
      }
    }
  }

  document.addEventListener("mousedown", e => {
    if (open && !open.menu.contains(e.target) && !open.btn.contains(e.target)) close();
  });
  addEventListener("resize", () => close());
  addEventListener("scroll", e => { if (open && !open.menu.contains(e.target)) place(); }, true);

  const scan = root => {
    if (root.nodeType !== 1) return;
    if (root.tagName === "SELECT") enhance(root);
    else root.querySelectorAll?.("select").forEach(enhance);
  };
  const start = () => {
    scan(document.body);
    new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(scan))).observe(document.body, { childList: true, subtree: true });
  };
  document.readyState === "loading" ? addEventListener("DOMContentLoaded", start) : start();
})();
