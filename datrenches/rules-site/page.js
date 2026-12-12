{
  // Search (words match at the start of a word, so "ems" finds EMS but not "items"; "4.2" finds rule 4.2), the section
  // index and picker that follow your scroll, copying a rule's link from its number, and "/" to jump to the search box.
  const q = document.getElementById('q');
  const clr = document.getElementById('clr');
  const kbd = document.querySelector('.search kbd');
  const count = document.getElementById('count');
  const none = document.getElementById('none');
  const main = document.querySelector('main');
  const toc = document.getElementById('toc');
  const jump = document.getElementById('jump');
  const toast = document.getElementById('toast');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const links = new Map([...toc.querySelectorAll('a')].map((a) => [a.dataset.s, a]));
  // text of every piece joined with spaces, so a rule number, table cells and zone tags don't run into each other
  const textOf = (el) => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const parts = [];
    while (walk.nextNode()) parts.push(walk.currentNode.data);
    return parts.join(' ');
  };
  const secs = [...document.querySelectorAll('section.sec')].map((el) => ({
    el,
    head: textOf(el.querySelector('h2')),
    parts: [...el.querySelectorAll('.grp, .tbl')],
    units: [...el.querySelectorAll('.rule, .tbl tbody tr')].map((u) => ({ u, html: u.innerHTML, text: textOf(u) })),
  }));
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = (w) => (/^[a-z0-9]/i.test(w) ? '\\b' : '') + escRe(w);
  const pad = () => parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
  let dirty = false;

  function mark(node, re) {
    const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const hits = [];
    while (walk.nextNode()) {
      re.lastIndex = 0;
      if (re.test(walk.currentNode.data)) hits.push(walk.currentNode);
    }
    for (const t of hits) {
      const frag = document.createDocumentFragment();
      let last = 0;
      re.lastIndex = 0;
      for (const m of t.data.matchAll(re)) {
        if (m.index > last) frag.append(t.data.slice(last, m.index));
        const k = document.createElement('mark');
        k.textContent = m[0];
        frag.append(k);
        last = m.index + m[0].length;
      }
      if (last < t.data.length) frag.append(t.data.slice(last));
      t.replaceWith(frag);
    }
  }

  function run() {
    const words = q.value.trim().split(/\s+/).filter(Boolean);
    clr.hidden = !words.length;
    if (kbd) kbd.hidden = words.length > 0;
    if (dirty) for (const s of secs) for (const x of s.units) x.u.innerHTML = x.html;
    dirty = false;
    if (!words.length) {
      for (const s of secs) {
        s.el.hidden = false;
        for (const p of s.parts) p.hidden = false;
        for (const x of s.units) x.u.hidden = false;
        links.get(s.el.id)?.classList.remove('dim');
      }
      count.hidden = true;
      none.hidden = true;
      return;
    }
    const tests = words.map((w) => new RegExp(pattern(w), 'i'));
    const re = new RegExp(words.map(pattern).join('|'), 'gi');
    let n = 0;
    let ns = 0;
    for (const s of secs) {
      const all = tests.every((t) => t.test(s.head));
      let any = false;
      for (const x of s.units) {
        const hit = all || tests.every((t) => t.test(x.text));
        x.u.hidden = !hit;
        if (hit) {
          any = true;
          n += 1;
          mark(x.u, re);
          dirty = true;
        }
      }
      for (const p of s.parts) p.hidden = !p.querySelector('.rule:not([hidden]), tbody tr:not([hidden])');
      s.el.hidden = !any;
      links.get(s.el.id)?.classList.toggle('dim', !any);
      if (any) ns += 1;
    }
    count.hidden = !n;
    count.textContent = `${n} ${n === 1 ? 'match' : 'matches'} in ${ns} ${ns === 1 ? 'section' : 'sections'}`;
    none.hidden = n > 0;
    none.querySelector('b').textContent = `“${q.value.trim()}”`;
    // scrolled down past the start of the results: go back up to them
    const top = main.getBoundingClientRect().top;
    if (top < pad()) scrollBy({ top: top - pad(), behavior: 'instant' });
  }
  const clear = () => { q.value = ''; run(); };

  q.addEventListener('input', run);
  q.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') clear();
  });
  clr.addEventListener('click', () => { clear(); q.focus(); });
  none.addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (b) { q.value = b.textContent; run(); }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== '/' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.target.closest?.('input, select, textarea, [contenteditable]')) return;
    ev.preventDefault();
    q.focus();
  });

  // the index: a section a search has hidden comes back when you pick it
  toc.addEventListener('click', (ev) => {
    const a = ev.target.closest('a');
    if (a && document.getElementById(a.dataset.s)?.hidden) clear();
  });
  jump.addEventListener('change', () => {
    const el = document.getElementById(jump.value);
    if (!el) return;
    if (el.hidden) clear();
    el.scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth', block: 'start' });
    history.replaceState(null, '', `#${el.id}`);
  });

  // a rule's number copies a link to it
  let timer = 0;
  const say = (text) => {
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => { toast.hidden = true; }, 2200);
  };
  main.addEventListener('click', (ev) => {
    const a = ev.target.closest('a.no');
    if (!a || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
    ev.preventDefault();
    const row = a.closest('.rule');
    history.replaceState(null, '', `#${row.id}`);
    for (const lit of document.querySelectorAll('.rule.lit')) lit.classList.remove('lit');
    void row.offsetWidth;
    row.classList.add('lit');
    const name = `rule ${a.textContent}`;
    const done = () => say(`Link to ${name} copied`);
    const fail = () => say(`The address bar has the link to ${name}`);
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(location.href).then(done, fail);
    else fail();
  });

  // the index and the picker follow the section you're reading
  const spy = new IntersectionObserver((list) => {
    for (const en of list) {
      if (!en.isIntersecting) continue;
      const id = en.target.id;
      for (const [s, a] of links) a.classList.toggle('on', s === id);
      if (jump.value !== id) jump.value = id;
      const a = links.get(id);
      if (a && toc.offsetParent && toc.scrollHeight > toc.clientHeight
        && (a.offsetTop < toc.scrollTop || a.offsetTop + a.offsetHeight > toc.scrollTop + toc.clientHeight)) {
        toc.scrollTo({ top: a.offsetTop - (toc.clientHeight - a.offsetHeight) / 2, behavior: calm.matches ? 'auto' : 'smooth' });
      }
    }
  }, { rootMargin: '-30% 0px -65% 0px' });
  for (const s of secs) spy.observe(s.el);
}
