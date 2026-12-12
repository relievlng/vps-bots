import { useEffect, useState } from "react";
import { Link } from "react-router";
import { Activity, AlertTriangle, ArrowUpCircle, Bot as BotIcon, GitBranch, Loader2, RefreshCw, SquareTerminal, WifiOff } from "lucide-react";
import { useApi } from "../lib/api";
import { ago, bytes, duration, pct, plural, shortSha, uptime } from "../lib/format";
import { useCan, useOverview, type Bot, type JobRow } from "../lib/session";
import { BotGlyph } from "../components/Layout";
import { BotActionButtons } from "../components/BotActions";
import { AreaChart } from "../components/Charts";
import { Badge, Button, Card, Empty, ErrorBox, JobBadge, Loading, Meter, Notice, PageHeader, StateBadge, StatusDot } from "../components/ui";
import { billingBadge } from "./BotBilling";

/** The time in UTC, ticking */
function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="num whitespace-nowrap">{now.toISOString().slice(11, 19)} UTC</span>;
}

/** A ring gauge: blue, amber over 75%, red over 90% */
function Ring({ label, value, sub }: { label: string; value: number | null | undefined; sub?: string }) {
  const v = Math.max(0, Math.min(100, value ?? 0));
  const r = 42;
  const c = 2 * Math.PI * r;
  const stroke = v > 90 ? "var(--color-bad)" : v > 75 ? "var(--color-warn)" : "var(--color-accent)";
  return (
    <div className="flex min-w-0 flex-col items-center gap-2.5">
      <div className="gauge">
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <circle cx="50" cy="50" r={r} fill="none" stroke="rgba(255,255,255,.07)" strokeWidth="6" />
          {/* Flat ends under 1%: a round end would leave a dot on an empty ring */}
          <circle className="arc" cx="50" cy="50" r={r} fill="none" stroke={stroke} strokeWidth="6" strokeLinecap={v < 1 ? "butt" : "round"}
            strokeDasharray={`${(v / 100) * c} ${c}`} />
        </svg>
        <div className="val num">{value == null ? "—" : `${Math.round(v)}%`}</div>
      </div>
      <div className="text-center">
        <div className="text-[13px] font-medium">{label}</div>
        {sub && <div className="mt-0.5 text-xs text-faint">{sub}</div>}
      </div>
    </div>
  );
}

/** How the bots are doing, in one plain sentence */
function summary(offline: boolean, total: number, up: number, down: number) {
  if (offline) return "Can't reach the VPS";
  if (!total) return "No bots yet";
  if (down) return total === 1 ? "Your bot needs attention" : `${down} of ${total} bots ${down === 1 ? "needs" : "need"} attention`;
  if (up < total) return `${up} of ${total} bots are running`; // the others have no status to tell
  return total === 1 ? "Your bot is running" : `All ${total} bots are running`;
}

/** The top of the page: one sentence saying whether everything is up, and the VPS's CPU, memory and disk */
function Hero() {
  const { data } = useOverview();
  if (!data) return null;
  const s = data.system;
  const bots = data.bots;
  const up = bots.filter((b) => b.state === "running").length;
  const down = bots.filter((b) => !data.stale && (b.state === "stopped" || b.state === "partial")).length;
  const offline = !data.agent.ok;
  // Red when the VPS is unreachable or a bot is stopped, amber when bots are only partly running
  const light = offline || (!data.stale && bots.some((b) => b.state === "stopped")) ? "stopped" : down ? "partial" : "running";
  const memPct = s ? (s.memory.used / s.memory.total) * 100 : null;
  const disk = s?.disks?.[0];
  const diskPct = disk ? (disk.used / disk.total) * 100 : null;
  const diskLabel = disk ? `Disk ${disk.mount.replace(/[\\/]+$/, "") || disk.mount}` : "Disk"; // the mount is "C:\", shown as "Disk C:"
  // While the VPS is unreachable nobody knows how many are running
  const facts: [string, string][] = [["Running", data.stale ? "—" : `${up} of ${bots.length}`]];
  if (s) facts.push(["Uptime", duration(s.uptime * 1000)], ["CPU", plural(s.cores, "core")], ["Node", s.node]);
  return (
    <section className="card p-6 sm:p-7">
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 text-[13px] text-dim">
            <StatusDot pulse state={light} />
            <span className="truncate">{s?.hostname || "vps"}</span>
            <span className="text-faint" aria-hidden="true">·</span>
            <Clock />
          </div>
          <h2 className="mt-3 text-[24px] font-semibold leading-tight tracking-tight sm:text-[28px]">{summary(offline, bots.length, up, down)}</h2>
          <div className="mt-5 flex flex-wrap gap-x-8 gap-y-3">
            {facts.map(([label, value]) => (
              <div key={label}>
                <div className="text-[12.5px] text-faint">{label}</div>
                <div className="num text-[14px] font-medium">{value}</div>
              </div>
            ))}
          </div>
        </div>
        {s && (
          <div className="grid grid-cols-3 gap-3 sm:flex sm:flex-wrap sm:justify-center sm:gap-10">
            <Ring label="CPU" value={s.cpu} sub={plural(s.cores, "core")} />
            <Ring label="Memory" value={memPct} sub={`${bytes(s.memory.used)} of ${bytes(s.memory.total)}`} />
            <Ring label={diskLabel} value={diskPct} sub={disk ? `${bytes(disk.free)} free` : undefined} />
          </div>
        )}
      </div>
    </section>
  );
}

function Load() {
  const { data } = useApi<{ metrics: any[] }>("/metrics?hours=24", { interval: 300_000 });
  const pts = data?.metrics || [];
  const cpu = pts.map((m) => ({ t: m.at, v: m.agent_ok ? m.cpu : null }));
  const mem = pts.map((m) => ({ t: m.at, v: m.agent_ok && m.mem_total ? (m.mem_used / m.mem_total) * 100 : null }));
  const empty = "The first points show up within 5 minutes.";
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="CPU" subtitle="Last 24 hours"><AreaChart points={cpu} emptyLabel={empty} /></Card>
      <Card title="Memory" subtitle="Last 24 hours"><AreaChart points={mem} emptyLabel={empty} /></Card>
    </div>
  );
}

/** One bot: what it is and whether it runs, what it uses, its code, and its buttons. index staggers the cards as they rise in. */
function BotCard({ bot, index, stale, memTotal }: { bot: Bot; index: number; stale: boolean; memTotal: number | null }) {
  const g = bot.git;
  const state = stale ? "unknown" : bot.state;
  const up = state === "running" || state === "partial";
  const canAdmin = useCan("admin");
  const bill = billingBadge(bot.billing);
  const memPct = memTotal && bot.memory ? (bot.memory / memTotal) * 100 : null;
  return (
    <div className={`card card-hover bot-card state-${state} rise-in flex flex-col`} style={{ animationDelay: `${index * 45}ms` }}>
      {/* This link touches the card's edges and the card clips what sticks out, so its focus ring is drawn inside it */}
      <Link to={`/bots/${bot.id}`} className="flex items-start gap-3 rounded-t-xl p-5 pb-4 focus-visible:-outline-offset-2!">
        <BotGlyph bot={bot} />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[15px] font-semibold" title={bot.name}>{bot.name}</h3>
          <p className="mt-0.5 line-clamp-1 text-[13px] text-dim">{bot.description}</p>
        </div>
        <StateBadge state={state} />
      </Link>
      <div className="mx-5 grid grid-cols-3 gap-4 border-y border-line py-3.5">
        <div>
          <div className="text-[12.5px] text-faint">Uptime</div>
          <div className="num mt-0.5 text-[14px] font-medium">{up ? uptime(bot.startedAt) : "—"}</div>
        </div>
        <div>
          <div className="text-[12.5px] text-faint">CPU</div>
          <div className="num mt-0.5 text-[14px] font-medium">{up ? pct(bot.cpu) : "—"}</div>
          <Meter value={up ? bot.cpu : 0} className="mt-2 !h-1" />
        </div>
        <div>
          <div className="text-[12.5px] text-faint">Memory</div>
          <div className="num mt-0.5 text-[14px] font-medium">{bot.memory ? bytes(bot.memory) : "—"}</div>
          <Meter value={memPct} className="mt-2 !h-1" />
        </div>
      </div>
      <div className="mt-3.5 flex min-h-6 flex-wrap items-center gap-1.5 px-5 text-xs text-dim">
        {bot.payment?.on && <Link to={`/bots/${bot.id}?tab=billing`}><Badge tone="bad">Payment mode</Badge></Link>}
        {bill && <Link to={`/bots/${bot.id}?tab=billing`}><Badge tone={bill.tone}>{bill.label}</Badge></Link>}
        {g?.isRepo ? (
          <>
            <GitBranch className="size-3.5 text-faint" />
            <span className="truncate font-mono">{g.branch}@{shortSha(g.commit?.hash)}</span>
            {!!g.behind && <Badge tone="accent"><ArrowUpCircle className="size-3" />{plural(g.behind, "update")}</Badge>}
            {!!g.dirty && <Badge tone="warn">{g.dirty} edited</Badge>}
            {bot.settings.autoDeploy && <Badge>auto-deploy</Badge>}
          </>
        ) : bot.git ? <span className="text-faint">Not linked to GitHub</span> : null}
      </div>
      <div className="mt-auto flex flex-wrap items-center gap-2 px-5 pb-5 pt-4">
        {bot.job ? (
          <span className="flex h-8 items-center gap-2 text-[13px] text-accent-2"><Loader2 className="size-3.5 animate-spin" /><span className="capitalize">{bot.job.action}</span>…</span>
        ) : !stale ? (
          <BotActionButtons bot={bot} size="sm" />
        ) : (
          <span className="text-xs text-faint">Status unknown while the VPS is unreachable</span>
        )}
        {canAdmin && (
          <Link to={`/bots/${bot.id}`} className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-dim transition-colors hover:bg-white/[0.06] hover:text-fg">
            <SquareTerminal className="size-3.5" />Console
          </Link>
        )}
      </div>
    </div>
  );
}

export function RecentJobs({ jobs, showBot = true }: { jobs: JobRow[]; showBot?: boolean }) {
  const { data } = useOverview();
  const names = new Map((data?.bots || []).map((b) => [b.id, b.name]));
  if (!jobs.length) return <Empty icon={Activity} title="Nothing yet">Starts, stops, restarts and updates show up here.</Empty>;
  return (
    <ul className="divide-y divide-line">
      {jobs.map((j) => (
        <li key={j.id} className="flex items-center gap-3 px-5 py-3 text-sm">
          <JobBadge status={j.status} />
          <div className="min-w-0 flex-1">
            {j.action === "command" && j.detail ? <code className="font-mono text-xs">{j.detail}</code> : <span className="font-medium capitalize">{j.action}</span>}
            {showBot && <> · <Link className="hover:underline underline-offset-2" to={`/bots/${j.bot_id}`}>{names.get(j.bot_id) || j.bot_id}</Link></>}
            {j.trigger === "billing" && j.detail && <span className="ml-1.5 text-xs text-dim">({j.detail.toLowerCase()})</span>}
            {j.commit_to && <span className="ml-1.5 font-mono text-xs text-dim">{shortSha(j.commit_from)}→{shortSha(j.commit_to)}</span>}
            {j.error && <div className="truncate text-xs text-bad">{j.error}</div>}
          </div>
          <div className="text-right text-xs text-dim">
            <div>{j.username || (j.trigger === "webhook" ? "GitHub" : "—")}</div>
            <div className="text-faint">{ago(j.started_at)}</div>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function Overview() {
  const { data, error, loading, reload } = useOverview();
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox error={error} onRetry={reload} />;
  if (!data) return null;
  const s = data.system;
  const down = data.bots.filter((b) => !data.stale && (b.state === "stopped" || b.state === "partial"));
  const lowDisk = s?.disks?.find((d) => d.free / d.total < 0.1);
  return (
    <>
      <PageHeader title="Overview" subtitle={`${s?.hostname || "vps"} · updates every 10 seconds`}
        actions={<Button icon={RefreshCw} onClick={reload}>Refresh</Button>} />

      <div className="space-y-8">
        {!data.agent.ok && (
          <Notice tone="bad" icon={WifiOff}>
            <b>Can't reach the VPS.</b> {data.agent.error}
            {data.staleAt && <> Showing the last snapshot from {ago(data.staleAt)}.</>}
          </Notice>
        )}
        {lowDisk && (
          <Notice tone="warn" icon={AlertTriangle}>
            <b>Disk {lowDisk.mount} is almost full</b>: {bytes(lowDisk.free)} left of {bytes(lowDisk.total)}. Bots and updates can fail when it runs out.
          </Notice>
        )}

        <Hero />

        <section>
          <div className="mb-3 flex items-center gap-2">
            <h2 className="text-[15px] font-semibold">Bots</h2>
            <span className="num text-sm text-faint">{data.bots.length}</span>
            {down.length > 0 && <Badge tone="bad" className="ml-auto">{down.length} not running</Badge>}
          </div>
          {data.bots.length ? (
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {data.bots.map((b, i) => <BotCard key={b.id} bot={b} index={i} stale={data.stale} memTotal={s?.memory.total ?? null} />)}
            </div>
          ) : (
            <Card><Empty icon={BotIcon} title="No bots yet">Add your bots to <code>bots.json</code> in the panel folder on the VPS.</Empty></Card>
          )}
        </section>

        {s && (
          <section>
            <h2 className="mb-3 text-[15px] font-semibold">VPS load</h2>
            <Load />
          </section>
        )}

        <Card title="Recent activity" padded={false} actions={<Link to="/activity" className="text-[13px] text-dim transition-colors hover:text-fg">View all</Link>}>
          <RecentJobs jobs={data.recentJobs} />
        </Card>
      </div>
    </>
  );
}
