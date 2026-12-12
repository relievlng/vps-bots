// Christmas string lights hanging under the nav: a twisted wire draped in swags with glass bulbs on sockets
(() => {
  const host = document.querySelector(".lights");
  if (!host) return;
  const NS = "http://www.w3.org/2000/svg";
  const COLORS = ["#ff3b4e", "#2fe08a", "#ffc23d", "#4aa8ff", "#ff8a3d"];
  const TOP = 3, SAG = 13, PER_SWAG = 4;

  const el = (tag, attrs, parent) => {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  };
  // Same bulb pattern every load so it doesn't reshuffle on resize
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

  function build() {
    seed = 7;
    const w = host.clientWidth, h = host.clientHeight;
    const swags = Math.max(3, Math.round(w / 175)), span = w / swags;
    const svg = el("svg", { width: w, height: h, viewBox: `0 0 ${w} ${h}`, "aria-hidden": "true" });
    const defs = el("defs", {}, svg);
    COLORS.forEach((c, i) => {
      const g = el("radialGradient", { id: `bulb${i}`, cx: "38%", cy: "35%", r: "75%" }, defs);
      el("stop", { offset: "0%", "stop-color": "#fff", "stop-opacity": ".95" }, g);
      el("stop", { offset: "28%", "stop-color": c }, g);
      el("stop", { offset: "100%", "stop-color": c, "stop-opacity": ".75" }, g);
    });
    el("filter", { id: "glow", x: "-100%", y: "-100%", width: "300%", height: "300%" }, defs)
      .appendChild(el("feGaussianBlur", { stdDeviation: "4" }));

    // Wire: quadratic swags from hook to hook, two strands twisted together
    const sags = Array.from({ length: swags }, () => SAG * (0.85 + rand() * 0.3));
    let d = `M0 ${TOP}`, d2 = `M0 ${TOP + 1}`;
    sags.forEach((sag, i) => {
      const x0 = i * span, x1 = x0 + span;
      d += ` Q${x0 + span / 2} ${TOP + sag * 2} ${x1} ${TOP}`;
      d2 += ` Q${x0 + span / 2} ${TOP + sag * 2 + 1.6} ${x1} ${TOP + 1}`;
    });
    el("path", { d: d2, class: "wire", opacity: ".55" }, svg);
    el("path", { d, class: "wire" }, svg);

    // Hooks where the swags meet
    for (let i = 0; i <= swags; i++) el("circle", { cx: i * span, cy: TOP, r: 1.6, class: "hook" }, svg);

    // Bulbs along each swag
    let n = 0;
    for (let i = 0; i < swags; i++) {
      const x0 = i * span, sag = sags[i];
      const cx = x0 + span / 2, cy = TOP + sag * 2;
      for (let k = 0; k < PER_SWAG; k++) {
        const t = (k + 0.5) / PER_SWAG, u = 1 - t;
        const x = u * u * x0 + 2 * u * t * cx + t * t * (x0 + span);
        const y = u * u * TOP + 2 * u * t * cy + t * t * TOP;
        const slope = Math.atan2(2 * u * (cy - TOP) + 2 * t * (TOP - cy), span) * 180 / Math.PI;
        const tilt = slope * 0.55 + (rand() - 0.5) * 14;
        const ci = n++ % COLORS.length, color = COLORS[ci];
        const g = el("g", { transform: `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${tilt.toFixed(1)})`, class: "bulb" }, svg);
        g.style.setProperty("--dur", `${(1.8 + rand() * 2.6).toFixed(2)}s`);
        g.style.setProperty("--delay", `${(-rand() * 4).toFixed(2)}s`);
        el("circle", { cx: 0, cy: 11, r: 8, fill: color, class: "halo", filter: "url(#glow)" }, g);
        el("path", { d: "M0 4.2C4.6 5 5 10.4 0 17C-5 10.4 -4.6 5 0 4.2Z", fill: `url(#bulb${ci})`, class: "glass" }, g);
        el("ellipse", { cx: -1.5, cy: 8.6, rx: 0.9, ry: 2.3, fill: "#fff", opacity: ".55" }, g);
        el("rect", { x: -2.7, y: -0.5, width: 5.4, height: 5.6, rx: 1.1, class: "socket" }, g);
        el("path", { d: "M-2.7 1.6h5.4M-2.7 3.4h5.4", class: "socket-line" }, g);
      }
    }
    host.replaceChildren(svg);
  }

  let timer;
  addEventListener("resize", () => { clearTimeout(timer); timer = setTimeout(build, 120); });
  build();
})();
