// Animated background: drifting, twinkling stars, the odd shooting star, and snow in the Christmas theme
(() => {
  const canvas = document.getElementById("stars");
  if (!canvas) return;
  // With "reduce motion" on (Windows: Animation effects off) the background still moves, just slower and calmer
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const speed = calm ? 0.45 : 1;
  const xmas = document.body.classList.contains("xmas");
  const ctx = canvas.getContext("2d");
  let stars = [], flakes = [], shooters = [], w = 0, h = 0, dpr = 1, wind = 0, nextShot = 0;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.width = innerWidth * dpr;
    h = canvas.height = innerHeight * dpr;
    canvas.style.width = innerWidth + "px";
    canvas.style.height = innerHeight + "px";
    const area = innerWidth * innerHeight;
    stars = Array.from({ length: Math.round(area / (xmas ? 12000 : 8000)) }, () => star(Math.random() * h));
    flakes = xmas ? Array.from({ length: Math.min(260, Math.round(area / 7000)) }, () => flake(Math.random() * h)) : [];
  }
  function star(y) {
    const depth = Math.random();
    return {
      x: Math.random() * w, y, depth,
      r: (0.4 + depth * 1.5) * dpr,
      vy: (0.05 + depth * 0.25) * dpr,
      a: 0.25 + depth * 0.65,
      tw: Math.random() * Math.PI * 2, ts: 0.01 + Math.random() * 0.04,
    };
  }
  function flake(y) {
    const depth = Math.random();
    return {
      x: Math.random() * w, y, depth,
      r: (0.8 + depth * 2.8) * dpr,
      vy: (0.35 + depth * 1.1) * dpr,
      sway: Math.random() * Math.PI * 2, ss: 0.008 + Math.random() * 0.02,
      a: 0.3 + depth * 0.6, crystal: depth > 0.9,
    };
  }
  function shoot(now) {
    shooters.push({ x: Math.random() * w * 0.8 + w * 0.2, y: Math.random() * h * 0.35, len: (90 + Math.random() * 120) * dpr,
                    v: (9 + Math.random() * 6) * dpr, life: 1 });
    nextShot = now + 5000 + Math.random() * 9000;
  }

  function drawCrystal(f) {
    ctx.save();
    ctx.translate(f.x, f.y);
    ctx.rotate(f.sway);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 0.9 * dpr;
    ctx.beginPath();
    for (let i = 0; i < 3; i++) {
      const a = (Math.PI / 3) * i;
      ctx.moveTo(Math.cos(a) * f.r * 1.6, Math.sin(a) * f.r * 1.6);
      ctx.lineTo(-Math.cos(a) * f.r * 1.6, -Math.sin(a) * f.r * 1.6);
    }
    ctx.stroke();
    ctx.restore();
  }

  function frame(now = 0) {
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#fff";
    for (const s of stars) {
      { s.y += s.vy * speed; s.tw += s.ts * speed; }
      if (s.y - s.r > h) Object.assign(s, star(-s.r * 2));
      ctx.globalAlpha = s.a * (0.55 + Math.sin(s.tw) * 0.45);
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fill();
    }

    if (!calm) {
      if (!nextShot) nextShot = now + 2500;
      if (now > nextShot) shoot(now);
      for (const m of shooters) {
        m.x -= m.v; m.y += m.v * 0.45; m.life -= 0.012;
        const tx = m.x + m.len, ty = m.y - m.len * 0.45;
        const g = ctx.createLinearGradient(m.x, m.y, tx, ty);
        g.addColorStop(0, `rgba(255,255,255,${Math.max(0, m.life)})`);
        g.addColorStop(1, "rgba(255,255,255,0)");
        ctx.globalAlpha = 1;
        ctx.strokeStyle = g;
        ctx.lineWidth = 1.6 * dpr;
        ctx.beginPath(); ctx.moveTo(m.x, m.y); ctx.lineTo(tx, ty); ctx.stroke();
      }
      shooters = shooters.filter(m => m.life > 0 && m.x + m.len > 0);
    }

    if (flakes.length) {
      wind += ((Math.sin(now / 9000) * 0.6) - wind) * 0.01;
      for (const f of flakes) {
        {
          f.sway += f.ss * speed;
          f.y += f.vy * speed;
          f.x += (Math.sin(f.sway) * 0.5 + wind) * dpr * (0.4 + f.depth) * speed;
        }
        if (f.y - f.r > h) Object.assign(f, flake(-f.r * 4));
        if (f.x > w + 10) f.x = -10; else if (f.x < -10) f.x = w + 10;
        ctx.globalAlpha = f.a;
        if (f.crystal) drawCrystal(f);
        else { ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2); ctx.fill(); }
      }
    }
    requestAnimationFrame(frame);
  }
  addEventListener("resize", resize);
  resize();
  frame();

  const nav = document.querySelector(".nav");
  if (nav) addEventListener("scroll", () => nav.classList.toggle("scrolled", scrollY > 8), { passive: true });
})();
