// Builds the Da Trenches rules website into out/site, and the same as out/da-trenches-rules-site.zip to upload:
//   /          the server rules, purple like the main bot
//   /faction/  the faction rules of engagement, red like the faction bot
// Rule text lives in server.mjs and faction.mjs (**bold** and `code` work there). page.js is the pages' script: search,
// the section index and picker that follow your scroll, and copying a rule's link from its number.
// urls.json "site" is the address it's hosted at (for the banner in link previews). It's hosted on Cloudflare Pages,
// project "datrenches-rules": open it, press "Create a new deployment" and upload the zip.
//   node build.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import server from './server.mjs';
import faction from './faction.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = 'C:/datrenches-bot/assets';
const UPDATED = '8 December 2026';
const script = fs.readFileSync(path.join(here, 'page.js'), 'utf8');
let urls = {};
try { urls = JSON.parse(fs.readFileSync(path.join(here, 'urls.json'), 'utf8')); } catch { /* no address yet */ }
const SITE = urls.site ? new URL(urls.site.endsWith('/') ? urls.site : `${urls.site}/`).href : null;

// Each page's colours: a near-black ground leaning to the bot's colour, lifted panels, and the bot's own purple or red
const THEMES = {
  purple: {
    name: 'purple', bg: '#0d0c12', surface: '#15131c', raised: '#1e1b28', ink: '#e6e4ee', mute: '#a29eb2',
    ac: '#8b5cf6', ac2: '#a78bfa', ac3: '#c4b5fd', icons: 'emojis', banner: 'banner.webp', logo: 'C:/datrenches-bot/data/brand-logo.png',
  },
  red: {
    name: 'red', bg: '#100c0d', surface: '#1a1314', raised: '#241a1b', ink: '#efe6e6', mute: '#b3a2a3',
    ac: '#ef4444', ac2: '#f87171', ac3: '#fca5a5', icons: 'emojis-red', banner: 'banner-red.png', logo: path.join(ASSETS, 'faction-logo-emoji.png'),
  },
};
// The two pages, for the switch at the top: the link to each from the server page (the address) and from /faction/
const PAGES = [
  { slug: 'server', label: 'Server rules', short: 'Server', from: { server: './', faction: '../' } },
  { slug: 'faction', label: 'Faction rules', short: 'Faction', from: { server: 'faction/', faction: './' } },
];
// Words the "no rule matches" note suggests
const TRY = { server: ['RDM', 'combat log', 'green zone'], faction: ['clip', 'crutch', 'sliding'] };

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`(.+?)`/g, '<code>$1</code>');
const LENS = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M16.5 16.5 21 21" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
const CROSS = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';

function build(page, dir) {
  const t = THEMES[page.theme];
  const used = new Set();
  const ic = (name, cls = 'ic', size = 20) => {
    used.add(name);
    return `<img class="${cls}" src="icons/${name}.png" alt="" width="${size}" height="${size}">`;
  };
  // "Violations may result in: COMSERV • KICK • BAN" → the words before the colon, then one tag per penalty
  const [penLabel, penList] = page.diff.split(':').map((s) => s.trim());
  const pens = penList.split('•').map((w) => w.trim()).map((w) => (w.length <= 2 ? w : w[0] + w.slice(1).toLowerCase()));

  let total = 0;
  const sections = page.sections.map((sec, i) => {
    const n = i + 1;
    let k = 0;
    const rule = (raw) => {
      const r = typeof raw === 'string' ? { text: raw } : raw;
      k += 1;
      total += 1;
      const id = `r${n}-${k}`;
      const lead = r.kind ? ic(r.kind === 'danger' ? 'warning' : 'info', 'ic in') : '';
      const label = r.label ? `<strong class="lbl">${md(r.label)}.</strong> ` : '';
      const chips = r.chips ? `<ul class="zones">${r.chips.map((c) => `<li>${md(c)}</li>`).join('')}</ul>` : '';
      const pen = r.penalty ? `<p class="pen">${ic('hammer', 'ic', 16)}<span>${md(r.penalty)}</span></p>` : '';
      return `<li class="rule${r.kind ? ` ${r.kind}` : ''}" id="${id}"><a class="no" href="#${id}" title="Copy a link to rule ${n}.${k}">${n}.${k}</a><div class="rt"><p>${lead}${label}${md(r.text)}</p>${chips}${pen}</div></li>`;
    };
    const groups = sec.groups ?? [{ rules: sec.rules ?? [] }];
    const body = groups.map((g) => `<div class="grp">${g.sub ? `<h3>${md(g.sub)}</h3>` : ''}${g.intro ? `<p class="intro">${md(g.intro)}</p>` : ''}${g.rules?.length ? `<ol class="rules">${g.rules.map(rule).join('')}</ol>` : ''}</div>`).join('');
    const tb = sec.table;
    const table = tb ? `<div class="tbl" id="${tb.id}"><table><caption>${md(tb.caption)}</caption><thead><tr>${tb.head.map((h, c) => `<th scope="col"${tb.num && c ? ' class="num"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${tb.rows.map((row) => `<tr>${row.map((cell, c) => `<td${tb.num && c ? ' class="num"' : ''}>${md(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '';
    const count = k ? `${k} ${k === 1 ? 'rule' : 'rules'}` : `${tb.rows.length} terms`;
    return `<section class="sec" id="${sec.id}" aria-labelledby="${sec.id}-h">
<header class="sec-h"><span class="sec-ic">${ic(sec.icon, 'ic', 26)}</span><div><h2 id="${sec.id}-h"><span class="sn">${n}</span>${esc(sec.title)}</h2><p class="sub">${count}</p></div></header>
${sec.intro ? `<p class="intro">${md(sec.intro)}</p>` : ''}${tb && sec.tableFirst ? table : ''}${body}${tb && !sec.tableFirst ? table : ''}
</section>`;
  });

  const toc = page.sections.map((s, i) => `<a href="#${s.id}" data-s="${s.id}"><span class="n">${i + 1}</span><span>${esc(s.short)}</span></a>`).join('');
  const jump = page.sections.map((s, i) => `<option value="${s.id}">${i + 1}. ${esc(s.short)}</option>`).join('');
  const tabs = PAGES.map((p) => `<a href="${p.from[page.slug]}"${p.slug === page.slug ? ' aria-current="page"' : ''}><span class="long">${p.label}</span><span class="short">${p.short}</span></a>`).join('');
  const footLinks = PAGES.filter((p) => p.slug !== page.slug).map((p) => `<a href="${p.from[page.slug]}">${p.label}</a>`).join('');
  const flow = page.flow
    ? `<div class="flow-wrap"><p class="flow-h">How beef gets approved</p><ol class="flow">${page.flow.map((f) => `<li><a href="#${f.to}">${ic(f.icon, 'ic', 28)}<b>${esc(f.title)}</b><span>${md(f.text)}</span></a></li>`).join('')}</ol></div>`
    : '';
  const url = SITE && new URL(page.slug === 'server' ? '' : 'faction/', SITE).href;
  const head = [
    `<meta name="description" content="${esc(page.lead)}">`,
    `<meta name="theme-color" content="${t.ac}">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="Da Trenches">',
    `<meta property="og:title" content="${esc(page.title)}">`,
    `<meta property="og:description" content="${esc(page.lead)}">`,
    ...(url ? [
      `<meta property="og:url" content="${url}">`,
      `<meta property="og:image" content="${new URL(t.banner, url).href}">`,
      '<meta name="twitter:card" content="summary_large_image">',
    ] : []),
    '<link rel="icon" type="image/png" href="logo.png">',
    '<link rel="apple-touch-icon" href="logo.png">',
  ].join('\n');
  const chevron = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1.5 6 6.5l5-5' fill='none' stroke='%23${t.mute.slice(1)}' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(page.title)}</title>
${head}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@600;700&amp;family=Inter:wght@400;500;600;700&amp;display=swap" rel="stylesheet">
<style>
/* VOICE an everyday rulebook for a roleplay city: firm, plain, quick to look things up in
   IDEA the city's printed rulebook: an index down the side, numbered articles, penalties stamped on as tags
   PICTURE the Da Trenches graffiti logo beside the title, lit in the bot's colour
   COLOUR near-black ground leaning ${t.name}, lifted panels, ${t.ac} like the bot for marks, red tags for penalties, green for safe zones
   TYPE Barlow Condensed 700 heads (compact, street-sign), Inter text
   LAYOUT laptop: slim top bar, title and logo side by side, then a sticky index beside one column of section panels;
          phone: logo, title, a sticky search with a section picker, then the sections */
:root{color-scheme:dark;--bg:${t.bg};--surface:${t.surface};--raised:${t.raised};--line:rgba(255,255,255,.08);--ink:${t.ink};--head:#fff;--mute:${t.mute};--ac:${t.ac};--ac2:${t.ac2};--ac3:${t.ac3};--tint:color-mix(in srgb,var(--ac) 15%,transparent);--pen:rgba(248,113,113,.13);--pen-ink:#fecaca;--green:#4ade80;--display:"Barlow Condensed","Arial Narrow",sans-serif;--text:Inter,"Segoe UI",system-ui,sans-serif;--top:64px;--gut:max(4vw,16px)}
*{box-sizing:border-box;min-width:0}
html{scroll-padding-top:calc(var(--top) + 20px)}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 var(--text);overflow-x:clip;-webkit-font-smoothing:antialiased}
img{max-width:100%}
a{color:var(--ac2)}
:focus-visible{outline:2px solid var(--ac2);outline-offset:2px}
strong{color:var(--head);font-weight:600}
code{font:500 .875em/1.4 ui-monospace,Consolas,monospace;background:var(--raised);color:var(--ac3);border:1px solid var(--line);border-radius:6px;padding:.05em .4em;overflow-wrap:anywhere}
mark{background:color-mix(in srgb,var(--ac) 42%,transparent);color:#fff;border-radius:3px;padding:0 1px}
.skip{position:absolute;left:12px;top:-80px;z-index:20;padding:10px 14px;border-radius:10px;background:var(--raised);color:var(--head)}
.skip:focus{top:12px}
.ic{width:20px;height:20px;vertical-align:-4px;flex:none}
.top{position:sticky;top:0;z-index:10;background:color-mix(in srgb,var(--bg) 84%,transparent);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);border-bottom:1px solid var(--line)}
.top-in{max-width:1240px;height:var(--top);margin:0 auto;padding:0 var(--gut);display:flex;align-items:center;justify-content:space-between;gap:16px}
.brand{display:flex;align-items:center;gap:10px;color:var(--head);text-decoration:none;font:700 24px/1 var(--display);white-space:nowrap}
.brand img{width:34px;height:34px;border-radius:50%}
.tabs{display:flex;gap:4px;padding:4px;background:var(--surface);border:1px solid var(--line);border-radius:12px}
.tabs a{display:flex;align-items:center;min-height:36px;padding:0 14px;border-radius:9px;color:var(--mute);font-size:14px;font-weight:600;text-decoration:none;white-space:nowrap}
.tabs a:hover{color:var(--head)}
.tabs a[aria-current]{background:var(--tint);color:var(--ac3)}
.tabs .short{display:none}
.hero{max-width:1240px;margin:0 auto;padding:clamp(32px,5vw,64px) var(--gut) clamp(28px,4vw,48px);display:grid;grid-template-columns:minmax(0,7fr) minmax(0,5fr);gap:clamp(24px,4vw,64px);align-items:center}
h1{margin:0 0 14px;font:700 clamp(46px,6vw,72px)/1 var(--display);letter-spacing:-.01em;color:var(--head);text-wrap:balance}
.lead{margin:0 0 24px;font-size:18px;max-width:58ch}
.pens{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 18px}
.pens span{color:var(--mute);font-size:14px;margin-right:4px}
.pens b{padding:5px 12px;border-radius:999px;background:var(--pen);color:var(--pen-ink);font-size:13px;font-weight:600}
.meta{margin:0;color:var(--mute);font-size:14px}
.art{display:block;width:100%;height:auto;filter:drop-shadow(0 0 40px color-mix(in srgb,var(--ac) 35%,transparent))}
.flow-wrap{grid-column:1/-1}
.flow-h{margin:0 0 12px;color:var(--mute);font-size:14px;font-weight:600}
.flow{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:14px}
.flow li{position:relative}
.flow a{display:grid;gap:6px;align-content:start;height:100%;padding:16px;border-radius:14px;background:var(--surface);border:1px solid var(--line);color:var(--ink);text-decoration:none}
.flow a:hover{border-color:color-mix(in srgb,var(--ac) 55%,var(--line))}
.flow b{font:700 22px/1.1 var(--display);color:var(--head)}
.flow span{font-size:14px;line-height:1.5;color:var(--mute)}
.flow li:not(:last-child)::after{content:"";position:absolute;right:-11px;top:30px;width:8px;height:8px;border-top:2px solid var(--ac2);border-right:2px solid var(--ac2);transform:rotate(45deg)}
.layout{max-width:1240px;margin:0 auto;padding:8px var(--gut) 72px;display:grid;grid-template-columns:250px minmax(0,1fr);gap:clamp(28px,4vw,56px);align-items:start}
.side{position:sticky;top:calc(var(--top) + 20px);display:flex;flex-direction:column;gap:14px;max-height:calc(100vh - var(--top) - 40px)}
.find{display:grid;gap:10px}
.search{display:flex;align-items:center;gap:8px;height:46px;padding:0 6px 0 13px;background:var(--surface);border:1px solid var(--line);border-radius:12px;color:var(--mute)}
.search:focus-within{border-color:var(--ac2)}
.search input{flex:1;height:100%;border:0;background:none;color:var(--head);font:16px var(--text);outline:none}
.search input::placeholder{color:var(--mute)}
.search input::-webkit-search-cancel-button{display:none}
.search kbd{font:600 12px/1 var(--text);padding:4px 7px;border-radius:6px;border:1px solid var(--line);color:var(--mute)}
.search button{flex:none;display:grid;place-items:center;width:34px;height:34px;padding:0;border:0;border-radius:8px;background:var(--raised);color:var(--head);cursor:pointer}
#jump{display:none;height:46px;padding:0 36px 0 13px;border:1px solid var(--line);border-radius:12px;background:var(--surface) ${chevron} no-repeat right 14px center;color:var(--head);font:600 14px var(--text);-webkit-appearance:none;appearance:none}
.toc{position:relative;display:grid;align-content:start;gap:2px;min-height:0;overflow-y:auto;padding:2px 4px 2px 0;scrollbar-width:thin;scrollbar-color:var(--raised) transparent}
.toc a{display:flex;align-items:center;gap:10px;min-height:36px;padding:6px 10px;border-radius:9px;color:var(--mute);font-size:14px;font-weight:500;line-height:1.3;text-decoration:none}
.toc .n{flex:none;width:1.7em;font-size:13px;font-variant-numeric:tabular-nums;opacity:.7}
.toc a:hover{color:var(--head);background:var(--surface)}
.toc a.on{color:var(--ac3);background:var(--tint)}
.toc a.on .n{opacity:1}
.toc a.dim{opacity:.35}
main{display:grid;gap:20px;max-width:820px}
.count{margin:0;color:var(--mute);font-size:14px}
.sec{background:var(--surface);border:1px solid var(--line);border-radius:18px;padding:clamp(20px,3vw,32px)}
.sec-h{display:flex;align-items:center;gap:14px;margin-bottom:10px}
.sec-ic{flex:none;display:grid;place-items:center;width:48px;height:48px;border-radius:13px;background:var(--tint)}
.sec-ic .ic{width:26px;height:26px}
h2{margin:0;font:700 clamp(26px,3vw,32px)/1.05 var(--display);color:var(--head)}
h2 .sn{color:var(--ac2);margin-right:10px;font-variant-numeric:tabular-nums}
.sub{margin:3px 0 0;color:var(--mute);font-size:14px}
.intro{margin:14px 0 4px}
h3{margin:24px 0 2px;font:700 22px/1.2 var(--display);color:var(--ac3)}
.rules{list-style:none;margin:6px 0 0;padding:0}
.rule{display:grid;grid-template-columns:3.2em minmax(0,1fr);gap:12px;padding:13px 12px;border-top:1px solid var(--line)}
.rules .rule:first-child,.rule.note+.rule,.rule.danger+.rule{border-top:0}
.no{color:var(--mute);font-size:14px;font-weight:600;font-variant-numeric:tabular-nums;text-decoration:none;line-height:1.85;white-space:nowrap}
.no:hover{color:var(--ac2)}
.rt p{margin:0}
.in{margin-right:7px}
.rule.note,.rule.danger{border-top:0;margin:8px 0;border-radius:12px}
.rule.note{background:var(--tint)}
.rule.danger{background:var(--pen)}
.pen{display:inline-flex;align-items:center;gap:7px;margin-top:9px!important;padding:4px 12px 4px 9px;border-radius:999px;background:var(--pen);color:var(--pen-ink);font-size:13px;font-weight:500}
.pen strong{color:#fff}
.zones{list-style:none;margin:12px 0 2px;padding:0;display:flex;flex-wrap:wrap;gap:8px}
.zones li{display:inline-flex;align-items:center;gap:8px;padding:5px 12px 5px 10px;background:var(--raised);border:1px solid var(--line);border-radius:999px;font-size:14px}
.zones li::before{content:"";flex:none;width:8px;height:8px;border-radius:50%;background:var(--green)}
.tbl{overflow-x:auto;margin:16px 0 4px;border:1px solid var(--line);border-radius:12px}
table{width:100%;border-collapse:collapse;font-size:15px}
caption{caption-side:top;text-align:left;padding:12px 16px;background:var(--raised);color:var(--head);font-size:14px;font-weight:600}
th{padding:10px 16px;text-align:left;color:var(--mute);font-size:13px;font-weight:600;border-top:1px solid var(--line)}
td{padding:10px 16px;border-top:1px solid var(--line)}
td:last-child{color:var(--head);font-weight:500}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.rule:target,.rule.lit{border-radius:12px;background:var(--tint);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ac) 55%,transparent);animation:flash 1.6s ease-out}
@keyframes flash{from{background:color-mix(in srgb,var(--ac) 40%,transparent)}}
.none{display:flex;gap:12px;align-items:center}
.none p{margin:0}
.try{margin:2px 0;padding:2px 10px;border:1px solid var(--line);border-radius:8px;background:var(--raised);color:var(--head);font:500 15px var(--text);cursor:pointer}
.try:hover{border-color:var(--ac2)}
.foot{border-top:1px solid var(--line);background:var(--surface)}
.foot-in{max-width:1240px;margin:0 auto;padding:clamp(32px,5vw,52px) var(--gut);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:22px 40px}
.foot h2{display:flex;align-items:center;gap:12px}
.foot h2 img{width:42px;height:42px;border-radius:50%}
.foot p{margin:8px 0 0;color:var(--mute);max-width:60ch}
.foot nav{display:flex;flex-wrap:wrap;gap:8px}
.foot nav a{display:flex;align-items:center;min-height:42px;padding:0 16px;border-radius:11px;border:1px solid var(--line);color:var(--ink);font-size:14px;font-weight:600;text-decoration:none}
.foot nav a:hover{border-color:var(--ac2);color:var(--head)}
.toast{position:fixed;left:50%;bottom:24px;z-index:30;transform:translateX(-50%);margin:0;padding:10px 16px;border-radius:12px;background:var(--raised);border:1px solid var(--line);color:var(--head);font-size:14px;font-weight:500;box-shadow:0 10px 30px rgba(0,0,0,.45);white-space:nowrap}
[hidden]{display:none!important}
@media(max-width:1000px){
.top{position:static}
html{scroll-padding-top:86px}
.layout{grid-template-columns:minmax(0,1fr);gap:20px}
.side{top:0;z-index:9;max-height:none;margin:0 calc(var(--gut) * -1);padding:10px var(--gut);background:color-mix(in srgb,var(--bg) 88%,transparent);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);border-bottom:1px solid var(--line)}
.find{grid-template-columns:minmax(0,1fr) minmax(0,38%)}
#jump{display:block}
.toc,.search kbd{display:none}
main{max-width:none}
}
@media(max-width:820px){
.hero{grid-template-columns:minmax(0,1fr);gap:8px}
.art{order:-1;max-width:460px;margin:0 auto 6px}
.flow{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;padding-bottom:6px;scrollbar-width:thin}
.flow li{flex:0 0 min(230px,72%);scroll-snap-align:start}
}
@media(max-width:560px){
.tabs .long{display:none}
.tabs .short{display:inline}
.brand{font-size:21px}
.lead{font-size:17px}
.find{grid-template-columns:minmax(0,1fr) minmax(0,42%)}
.rule{grid-template-columns:2.7em minmax(0,1fr);gap:10px;padding:12px 6px}
.sec{border-radius:16px}
.sec-ic{width:42px;height:42px}
table{font-size:14px}
th,td{padding:9px 12px}
}
@media(prefers-reduced-motion:no-preference){html{scroll-behavior:smooth}}
@media(prefers-reduced-motion:reduce){.rule:target,.rule.lit{animation:none}}
</style>
</head>
<body>
<a class="skip" href="#rules">Skip to the rules</a>
<header class="top"><div class="top-in">
<a class="brand" href="${PAGES[0].from[page.slug]}"><img src="logo.png" alt="" width="34" height="34"><span>Da Trenches</span></a>
<nav class="tabs" aria-label="Rule books">${tabs}</nav>
</div></header>
<section class="hero">
<div>
<h1>${esc(page.h1)}</h1>
<p class="lead">${md(page.lead)}</p>
<p class="pens"><span>${esc(penLabel)}</span>${pens.map((p) => `<b>${esc(p)}</b>`).join('')}</p>
<p class="meta">${page.sections.length} sections and ${total} rules, last updated ${UPDATED}.</p>
</div>
<img class="art" src="${t.banner}" width="1000" height="395" alt="Da Trenches">
${flow}
</section>
<div class="layout" id="rules">
<aside class="side" aria-label="Find a rule">
<div class="find">
<label class="search">${LENS}<input id="q" type="search" placeholder="Search the rules" aria-label="Search the rules" autocomplete="off" spellcheck="false"><kbd>/</kbd><button id="clr" type="button" aria-label="Clear the search" hidden>${CROSS}</button></label>
<select id="jump" aria-label="Jump to a section">${jump}</select>
</div>
<nav class="toc" id="toc" aria-label="Sections">${toc}</nav>
</aside>
<main>
<p class="count" id="count" role="status" aria-live="polite" hidden></p>
${sections.join('\n')}
<div class="sec none" id="none" hidden>${ic('info', 'ic', 26)}<p>No rule matches <b></b>. Try one word, like ${TRY[page.slug].map((w) => `<button class="try" type="button">${w}</button>`).join(' ')}</p></div>
</main>
</div>
<footer class="foot"><div class="foot-in">
<div>
<h2><img src="logo.png" alt="" width="42" height="42">Thank you for playing Da Trenches!</h2>
<p>Respect everyone and follow the rules. <strong>Don't say you weren't warned!</strong></p>
</div>
<nav aria-label="More">${footLinks}<a href="#">Back to top</a></nav>
</div></footer>
<p class="toast" id="toast" role="status" aria-live="polite" hidden></p>
<script>
${script}</script>
</body>
</html>
`;

  fs.mkdirSync(path.join(dir, 'icons'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  fs.copyFileSync(path.join(ASSETS, t.banner), path.join(dir, t.banner));
  fs.copyFileSync(t.logo, path.join(dir, 'logo.png'));
  for (const name of used) fs.copyFileSync(path.join(ASSETS, t.icons, `${name}.png`), path.join(dir, 'icons', `${name}.png`));
  console.log(`${path.relative(here, dir)}: ${page.sections.length} sections, ${total} rules, ${used.size} icons, ${(html.length / 1024).toFixed(1)} KB html`);
}

const site = path.join(here, 'out', 'site');
fs.rmSync(site, { recursive: true, force: true });
build(server, site);
build(faction, path.join(site, 'faction'));

const P = THEMES.purple;
fs.writeFileSync(path.join(site, '404.html'), `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found · Da Trenches Rules</title>
<link rel="icon" type="image/png" href="/logo.png">
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:${P.bg};color:${P.ink};font:16px/1.6 Inter,"Segoe UI",system-ui,sans-serif}
main{max-width:460px;background:${P.surface};border:1px solid rgba(255,255,255,.08);border-radius:18px;padding:28px}
img{width:44px;height:44px;border-radius:50%}
h1{margin:12px 0 4px;font-size:26px;color:#fff}
p{margin:0 0 18px;color:${P.mute}}
a{display:inline-flex;align-items:center;min-height:44px;padding:0 16px;margin:0 8px 8px 0;border-radius:11px;color:#fff;font-weight:600;text-decoration:none}
a:focus-visible{outline:2px solid ${P.ac2};outline-offset:2px}
</style>
</head>
<body>
<main>
<img src="/logo.png" alt="">
<h1>Page not found</h1>
<p>That page isn't here. The Da Trenches rules are on these two pages:</p>
<a href="/" style="background:#7c4ddb">Server rules</a><a href="/faction/" style="background:#c73a3a">Faction rules</a>
</main>
</body>
</html>
`);

// the same as a zip, files at its top level (Windows' own tar writes zips with / in paths, which every host reads)
const zip = path.join(here, 'out', 'da-trenches-rules-site.zip');
fs.rmSync(zip, { force: true });
execFileSync('tar', ['-a', '-cf', zip, '-C', site, ...fs.readdirSync(site)]);
console.log(`out/site + ${path.basename(zip)} (${(fs.statSync(zip).size / 1024).toFixed(0)} KB): ready to upload${SITE ? ` (link previews for ${SITE})` : ''}`);
