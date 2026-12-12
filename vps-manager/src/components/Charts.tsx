// Small hand-made charts: a single-series area chart with a hover crosshair, and a status strip.
import { useId, useMemo, useRef, useState } from "react";
import { cx } from "./ui";

interface Point { t: number; v: number | null }

/** One series over time. The title above it names the series, so there's no legend. */
export function AreaChart({ points, max = 100, height = 120, format = (v: number) => `${v.toFixed(0)}%`, emptyLabel = "No data yet" }:
  { points: Point[]; max?: number; height?: number; format?: (v: number) => string; emptyLabel?: string }) {
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const gid = "g" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const W = 600, H = height, padTop = 8, padBottom = 18;
  const valid = points.filter((p) => p.v != null) as { t: number; v: number }[];
  const geo = useMemo(() => {
    if (valid.length < 2) return null;
    const t0 = valid[0].t, t1 = valid[valid.length - 1].t;
    const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * W;
    const y = (v: number) => padTop + (1 - Math.min(v, max) / max) * (H - padTop - padBottom);
    // Break the line where a sample is missing (VPS unreachable)
    const segs: { t: number; v: number }[][] = [];
    let cur: { t: number; v: number }[] = [];
    for (const p of points) {
      if (p.v == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push(p as { t: number; v: number });
    }
    if (cur.length) segs.push(cur);
    const line = segs.map((s) => s.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("")).join("");
    const area = segs.filter((s) => s.length > 1).map((s) =>
      `M${x(s[0].t).toFixed(1)},${H - padBottom}` + s.map((p) => `L${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("") + `L${x(s[s.length - 1].t).toFixed(1)},${H - padBottom}Z`).join("");
    return { x, y, line, area, t0, t1 };
  }, [points, max, H]);

  if (!geo) return <div className="flex items-center justify-center text-center text-[12.5px] text-faint" style={{ height }}>{emptyLabel}</div>;

  const onMove = (e: React.MouseEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const t = geo.t0 + ((e.clientX - r.left) / r.width) * (geo.t1 - geo.t0);
    let best = 0;
    for (let i = 1; i < valid.length; i++) if (Math.abs(valid[i].t - t) < Math.abs(valid[best].t - t)) best = i;
    setHover(best);
  };
  const h = hover != null ? valid[hover] : null;
  const grid = [0.5, 1].map((f) => geo.y(max * f));
  const time = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

  return (
    <div className="fade-in relative">
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block w-full overflow-visible" style={{ height }}
        onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label={`Chart, latest ${format(valid[valid.length - 1].v)}`}>
        <defs>
          <linearGradient id={`${gid}-fill`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--color-accent)" stopOpacity={0.2} />
            <stop offset="1" stopColor="var(--color-accent)" stopOpacity={0} />
          </linearGradient>
        </defs>
        {grid.map((gy, i) => <line key={i} x1={0} x2={W} y1={gy} y2={gy} stroke="var(--color-line)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />)}
        <line x1={0} x2={W} y1={H - padBottom} y2={H - padBottom} stroke="var(--color-line-2)" vectorEffect="non-scaling-stroke" />
        <path d={geo.area} fill={`url(#${gid}-fill)`} />
        <path d={geo.line} fill="none" stroke="var(--color-accent)" strokeWidth={1.75} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        {h && <line x1={geo.x(h.t)} x2={geo.x(h.t)} y1={padTop} y2={H - padBottom} stroke="rgba(255,255,255,.25)" vectorEffect="non-scaling-stroke" />}
      </svg>
      {h && (
        <>
          <span className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-panel bg-accent"
            style={{ left: `${(geo.x(h.t) / W) * 100}%`, top: geo.y(h.v) }} />
          <div className="fade-in pointer-events-none absolute top-0 z-10 -translate-x-1/2 rounded-md border border-line-2 bg-panel-3 px-2 py-1 text-xs shadow-lg whitespace-nowrap"
            style={{ left: `${Math.min(88, Math.max(12, (geo.x(h.t) / W) * 100))}%` }}>
            <span className="num font-semibold">{format(h.v)}</span> <span className="text-dim">at {time(h.t)}</span>
          </div>
        </>
      )}
      <div className="num mt-1 flex justify-between text-[11px] text-faint">
        <span>{time(geo.t0)}</span>
        <span>{time(geo.t1)}</span>
      </div>
    </div>
  );
}

const STATE_COLOR: Record<string, string> = { running: "bg-ok", partial: "bg-warn", stopped: "bg-bad", unknown: "bg-white/[0.14]" };
const STATE_LABEL: Record<string, string> = { running: "Running", partial: "Partly running", stopped: "Stopped", unknown: "No data" };

/** One cell per 5-minute snapshot: green running, amber partial, red stopped, gray no data. Hover shows when and what. */
export function StatusStrip({ points, hours = 24 }: { points: { at: number; state: string }[]; hours?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const slots = 96; // 15-minute cells over 24 h
  const end = Date.now();
  const start = end - hours * 3600_000;
  const size = (end - start) / slots;
  const cells = Array.from({ length: slots }, (_, i) => {
    const from = start + i * size, to = from + size;
    const inCell = points.filter((p) => p.at >= from && p.at < to);
    const state = inCell.some((p) => p.state === "stopped") ? "stopped" : inCell.some((p) => p.state === "partial") ? "partial"
      : inCell.some((p) => p.state === "running") ? "running" : "unknown";
    return { from, state };
  });
  const known = points.filter((p) => p.state !== "unknown");
  const up = known.length ? (known.filter((p) => p.state === "running").length / known.length) * 100 : null;
  return (
    <div>
      <div className="relative flex h-8 gap-[2px]" onMouseLeave={() => setHover(null)}>
        {cells.map((c, i) => (
          <div key={i} onMouseEnter={() => setHover(i)} className={cx("flex-1 rounded-[2px] transition-[opacity,background-color]", STATE_COLOR[c.state], hover != null && hover !== i && "opacity-60")} />
        ))}
        {hover != null && (
          <div className="fade-in pointer-events-none absolute -top-9 z-10 -translate-x-1/2 rounded-md border border-line-2 bg-panel-3 px-2 py-1 text-xs shadow-lg whitespace-nowrap"
            style={{ left: `${Math.min(90, Math.max(10, ((hover + 0.5) / slots) * 100))}%` }}>
            <span className="font-medium">{STATE_LABEL[cells[hover].state]}</span>{" "}
            <span className="num text-dim">{new Date(cells[hover].from).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</span>
          </div>
        )}
      </div>
      <div className="num mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-faint">
        <span>{hours} h ago</span>
        <span className="flex items-center gap-3">
          {(["running", "partial", "stopped", "unknown"] as const).map((s) => (
            <span key={s} className="flex items-center gap-1"><span className={cx("size-2 rounded-[2px]", STATE_COLOR[s])} />{STATE_LABEL[s]}</span>
          ))}
        </span>
        <span>{up == null ? "No snapshots yet" : `${up.toFixed(up === 100 ? 0 : 1)}% up`} · now</span>
      </div>
    </div>
  );
}
