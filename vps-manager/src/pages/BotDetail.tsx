import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import {
  Activity, AlertTriangle, ArrowDownToLine, ArrowLeft, Bell, CloudDownload, Download, ExternalLink, FileText, FolderOpen,
  GitBranch, GitCommitHorizontal, Link2, Loader2, Receipt, RefreshCw, Save, ScrollText, Search, Settings2, Webhook, Zap, CreditCard, SquareTerminal,
  Cpu, MemoryStick, Timer, Check, Copy, Eye, EyeOff, KeyRound,
} from "lucide-react";
import { patch, post, useApi } from "../lib/api";
import { ago, bytes, dateTime, duration, pct, plural, shortSha, uptime } from "../lib/format";
import { useCan, useOverview, type Bot, type GitInfo, type JobRow } from "../lib/session";
import { BotGlyph } from "../components/Layout";
import { BotActionButtons, useBotJob } from "../components/BotActions";
import { BotConsole, type LiveState } from "../components/BotConsole";
import { StatusStrip } from "../components/Charts";
import { useConfirm, useToast } from "../components/feedback";
import {
  Badge, Button, Card, Code, CopyButton, Empty, ErrorBox, Field, Input, JobBadge, Loading, Modal, Notice, Select, StateBadge,
  StatusDot, TabPanel, Tabs, Textarea, Toggle, cx, table,
} from "../components/ui";
import { NovelSubs } from "./subs/NovelSubs";
import { Github } from "../components/GithubIcon";
import { BillingTab, PaymentBanner, billingBadge } from "./BotBilling";

interface LogFile { index: number; name: string; path: string; size: number | null; modified: number | null; exists: boolean }
type BotFull = Bot & { logFiles: LogFile[]; jobs: any[] };

type Tab = "console" | "overview" | "logs" | "github" | "history" | "subscriptions" | "billing" | "settings";

export function BotDetail() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const canAdmin = useCan("admin");
  const home: Tab = canAdmin ? "console" : "overview";
  const tab = (params.get("tab") as Tab) || home;
  const setTab = (t: Tab) => setParams(t === home ? {} : { tab: t }, { replace: true });
  const { data, error, loading, reload } = useApi<{ bot: BotFull; history: JobRow[] }>(`/bots/${id}`, { interval: 10_000 });
  const overview = useOverview();
  const [live, setLive] = useState<{ id: string; state: LiveState } | null>(null);
  const lastJob = useRef<string | null>(null);

  if (loading && !data) return <Loading />;
  if (error && !data) {
    const cached = overview.data?.bots.find((b) => b.id === id);
    return (
      <>
        <BackLink />
        {cached && <h1 className="mb-4 text-[26px] font-semibold leading-tight tracking-tight">{cached.name}</h1>}
        <ErrorBox error={error} onRetry={reload} />
      </>
    );
  }
  if (!data) return null;
  // While the console is open its stream has the freshest status; otherwise use the 10-second poll
  const liveNow = tab === "console" && live?.id === data.bot.id ? live.state : null;
  const bot: BotFull = liveNow ? { ...data.bot, ...liveNow } : data.bot;
  const onLive = (s: LiveState) => {
    setLive({ id: data.bot.id, state: s });
    const jobId = s.job?.id ?? null;
    if (lastJob.current && jobId !== lastJob.current) { reload(); overview.reload(); } // an action finished: refresh git info, history
    lastJob.current = jobId;
  };

  const tabs: { id: Tab; label: string; icon: any; count?: number | null }[] = [
    ...(canAdmin ? [{ id: "console" as Tab, label: "Console", icon: SquareTerminal }] : []),
    { id: "overview", label: "Overview", icon: Activity },
    ...(canAdmin && bot.logs ? [{ id: "logs" as Tab, label: "Logs", icon: ScrollText }] : []),
    ...(bot.git ? [{ id: "github" as Tab, label: "GitHub", icon: Github, count: bot.git.behind || null }] : []),
    { id: "history", label: "History", icon: FileText },
    ...(bot.subscriptions ? [{ id: "subscriptions" as Tab, label: "Subscriptions", icon: CreditCard }] : []),
    { id: "billing", label: "Billing", icon: Receipt },
    { id: "settings", label: "Settings", icon: Settings2 },
  ];

  return (
    <>
      <BackLink />
      <div className="mb-7 flex flex-wrap items-start gap-4">
        <BotGlyph bot={bot} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-[26px] font-semibold leading-tight tracking-tight sm:text-[28px]">{bot.name}</h1>
            <StateBadge state={bot.state} />
            {bot.payment?.on && <button onClick={() => setTab("billing")}><Badge tone="bad">Payment mode</Badge></button>}
            {billingBadge(bot.billing) && <button onClick={() => setTab("billing")}><Badge tone={billingBadge(bot.billing)!.tone}>{billingBadge(bot.billing)!.label}</Badge></button>}
            {bot.kind === "service" && <Badge>service</Badge>}
            {bot.language && <Badge>{bot.language}</Badge>}
          </div>
          <p className="mt-1 text-sm text-dim">{bot.description}</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-dim">
            <span className="flex items-center gap-1.5"><FolderOpen className="size-3.5" /><span className="font-mono">{bot.path}</span></span>
            {bot.links.map((l) => (
              <a key={l.url} href={l.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 transition-colors hover:text-fg"><ExternalLink className="size-3.5" />{l.label}</a>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <BotActionButtons bot={bot} onFinished={reload} quiet={tab === "console"} />
        </div>
      </div>

      <PaymentBanner bot={bot} className="mb-6" onOpen={tab === "billing" ? undefined : () => setTab("billing")} />
      <LiveStats bot={bot} />
      {bot.job && tab !== "console" && <RunningJob bot={bot} />}

      <Tabs tabs={tabs} value={tab} onChange={setTab} className="mb-6" />
      {/* Keyed on the tab: the content slides in from the side of the tab you picked, and stays put on the 10-second refresh */}
      <TabPanel value={tab} order={tabs.map((t) => t.id)}>
        {tab === "console" && canAdmin && <BotConsole bot={bot} onState={onLive} />}
        {tab === "overview" && <OverviewTab bot={bot} />}
        {tab === "logs" && <LogsTab bot={bot} />}
        {tab === "github" && <GitTab bot={bot} reload={reload} />}
        {tab === "history" && <HistoryTab history={data.history} />}
        {tab === "subscriptions" && bot.subscriptions === "novel" && <NovelSubs botId={bot.id} />}
        {tab === "billing" && <BillingTab bot={bot} reload={reload} />}
        {tab === "settings" && <SettingsTab bot={bot} reload={reload} />}
      </TabPanel>
    </>
  );
}

function LiveStats({ bot }: { bot: Bot }) {
  const up = bot.state === "running" || bot.state === "partial";
  const running = bot.components.filter((c) => c.running).length;
  const tiles = [
    { label: "Status", icon: Activity, value: <span className="flex items-center gap-2"><StatusDot pulse state={bot.state} />{STATE_WORD[bot.state] || bot.state}</span>,
      sub: bot.components.length > 1 ? `${running} of ${bot.components.length} parts running` : bot.job ? `${bot.job.action} in progress` : null },
    { label: "CPU", icon: Cpu, value: up ? pct(bot.cpu) : "—" },
    { label: "Memory", icon: MemoryStick, value: up ? bytes(bot.memory) : "—" },
    { label: "Uptime", icon: Timer, value: up ? uptime(bot.startedAt) : "—" },
  ];
  return (
    <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
      {tiles.map((t, i) => (
        <div key={t.label} className="card rise-in px-5 py-4" style={{ animationDelay: `${i * 45}ms` }}>
          <div className="flex items-center gap-2 text-[13px] text-dim"><t.icon className="size-4 text-faint" />{t.label}</div>
          <div className="num mt-2 text-xl font-semibold tracking-tight">{t.value}</div>
          {t.sub && <div className="mt-1 text-xs text-faint">{t.sub}</div>}
        </div>
      ))}
    </div>
  );
}
const STATE_WORD: Record<string, string> = { running: "Running", partial: "Partly running", stopped: "Stopped", unknown: "Unknown" };

function BackLink() {
  return <Link to="/" className="mb-4 inline-flex items-center gap-1.5 text-[13px] text-dim transition-colors hover:text-fg"><ArrowLeft className="size-4" />Overview</Link>;
}

function RunningJob({ bot }: { bot: Bot }) {
  const { openJob, console } = useBotJob();
  return (
    <Notice tone="info" icon={Loader2} className="mb-6 [&>svg]:animate-spin">
      {bot.job!.action === "restart-part" ? `Restart ${bot.job!.meta?.part || "part"}` : <span className="capitalize">{bot.job!.action}</span>} is running{bot.job!.meta?.user ? ` (started by ${bot.job!.meta.user})` : ""} · {duration(Date.now() - bot.job!.startedAt)}
      <button className="ml-2 font-medium underline underline-offset-2" onClick={() => openJob(bot.job!.id, `${bot.job!.action} · ${bot.name}`)}>Show output</button>
      {console}
    </Notice>
  );
}

// ---- Overview ---------------------------------------------------------------------------------------------------------
function OverviewTab({ bot }: { bot: BotFull }) {
  const { data } = useApi<{ points: { at: number; state: string }[] }>(`/bots/${bot.id}/status-history?hours=24`, { interval: 300_000 });
  const canAdmin = useCan("admin");
  const isOwner = useCan("owner");
  const confirm = useConfirm();
  const { run, busy, console: jobConsole } = useBotJob();
  // Parts with their own "restart" in bots.json (e.g. each Void bot) get a Restart button: the other parts keep running
  const restartable = canAdmin && bot.components.some((c) => c.restart && c.key);
  async function restartPart(c: Bot["components"][number]) {
    if (!(await confirm({
      title: `${c.running ? "Restart" : "Start"} ${c.name}?`, confirmLabel: c.running ? "Restart" : "Start",
      body: <>Only <b className="text-fg">{c.name}</b> {c.running ? "restarts" : "starts"}. The rest of {bot.name} keeps running as it is.</>,
    }))) return;
    run(bot, `part:${c.key}`, {}, `/bots/${bot.id}/parts/${c.key}/restart`, `Restart ${c.name} · ${bot.name}`);
  }
  return (
    <div className="space-y-6">
      {jobConsole}
      <Card title="Processes" subtitle={restartable ? "What's running for each part of this bot. Restart one part on its own here." : "What's running for each part of this bot"} padded={false}>
        <div className={table.wrap}>
          <table className={table.table}>
            <thead><tr>{["Part", "Status", "PID", "Uptime", "Memory", "CPU", ...(restartable ? [""] : [])].map((h, i) => <th key={h || i} className={table.th}>{h}</th>)}</tr></thead>
            <tbody>
              {bot.components.map((c) => (
                <tr key={c.name} className={table.tr}>
                  <td className={table.td}><span className="font-medium">{c.name}</span>{c.optional && <Badge className="ml-2">optional</Badge>}</td>
                  <td className={table.td}><span className="flex items-center gap-2"><StatusDot state={c.running ? "running" : "stopped"} />{c.running ? "Running" : "Not running"}</span></td>
                  <td className={cx(table.td, "num font-mono text-xs text-dim")}>{c.pids.join(", ") || "—"}</td>
                  <td className={cx(table.td, "num")}>{c.running ? uptime(c.startedAt) : "—"}</td>
                  {/* shared: a bot inside a program it shares with others; the program's own row has the memory and CPU */}
                  <td className={cx(table.td, "num")} title={c.shared ? "Shared with the other bots in the same program" : undefined}>{c.running && !c.shared ? bytes(c.memory) : "—"}</td>
                  <td className={cx(table.td, "num")} title={c.shared ? "Shared with the other bots in the same program" : undefined}>{c.running && !c.shared ? pct(c.cpu) : "—"}</td>
                  {restartable && (
                    <td className={cx(table.td, "text-right")}>
                      {c.restart && c.key && (
                        <Button size="sm" icon={RefreshCw} loading={busy === `part:${c.key}`} disabled={!!bot.job || !!busy}
                          title={bot.job ? `Wait for "${bot.job.action}" to finish` : undefined} onClick={() => restartPart(c)}>
                          {c.running ? "Restart" : "Start"}
                        </Button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {isOwner && <TokensCard bot={bot} />}
      <Card title="Last 24 hours" subtitle="From the 5-minute health checks">
        <StatusStrip points={data?.points || []} />
      </Card>
      {bot.settings.notes && (
        <Card title="Notes"><p className="whitespace-pre-wrap text-sm text-dim">{bot.settings.notes}</p></Card>
      )}
    </div>
  );
}

// ---- Bot tokens (owners only) -----------------------------------------------------------------------------------------

interface BotToken { part: string; name: string; set: boolean; botId: string | null; file: string; setting: string }

// Each bot's Discord token, hidden until an owner presses Show or Copy. The value is fetched only on that press (it
// isn't in the page's data), and every press is written to the audit log. Parts get a token in bots.json ("token").
function TokensCard({ bot }: { bot: BotFull }) {
  const { data } = useApi<{ tokens: BotToken[] }>(`/bots/${bot.id}/tokens`);
  if (!data?.tokens.length) return null;
  return (
    <Card title="Bot tokens" icon={KeyRound} subtitle="Only owners can see this. Every Show and Copy is written to the audit log." padded={false}>
      <div className={table.wrap}>
        <table className={table.table}>
          <tbody>{data.tokens.map((t) => <TokenRow key={t.part} botId={bot.id} t={t} />)}</tbody>
        </table>
      </div>
    </Card>
  );
}

function TokenRow({ botId, t }: { botId: string; t: BotToken }) {
  const toast = useToast();
  const [shown, setShown] = useState<string | null>(null);
  const [busy, setBusy] = useState<"show" | "copy" | null>(null);
  const [copied, setCopied] = useState(false);
  // A shown token hides itself again after 30 seconds
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(null), 30_000);
    return () => clearTimeout(timer);
  }, [shown]);
  async function fetchToken(why: "show" | "copy") {
    setBusy(why);
    try {
      return (await post<{ token: string }>(`/bots/${botId}/tokens/${encodeURIComponent(t.part)}`, { why })).token;
    } catch (e: any) {
      toast("error", e?.message || "Couldn't read the token.");
      return null;
    } finally {
      setBusy(null);
    }
  }
  async function toggle() {
    if (shown) return setShown(null);
    setShown(await fetchToken("show"));
  }
  async function copy() {
    const token = await fetchToken("copy");
    if (!token) return;
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast("error", "The browser blocked copying. Press Show and copy it by hand.");
    }
  }
  return (
    <tr className={table.tr}>
      <td className={cx(table.td, "w-48 align-top")}>
        <div className="font-medium">{t.name}</div>
        <div className="mt-0.5 text-xs text-faint" title={t.file}>{t.setting} · {t.file.split(/[\\/]/).pop()}</div>
      </td>
      <td className={cx(table.td, "align-top")}>
        {!t.set ? <span className="text-sm text-dim">Not set</span> : shown ? (
          <Code className="block select-all break-all">{shown}</Code>
        ) : (
          <span className="font-mono text-sm tracking-widest text-faint" aria-label="Hidden">••••••••••••••••••••••••</span>
        )}
        {t.botId && <div className="mt-1 text-xs text-faint">Bot ID {t.botId}</div>}
      </td>
      <td className={cx(table.td, "whitespace-nowrap text-right align-top")}>
        {t.set && (
          <span className="inline-flex gap-2">
            <Button size="sm" variant="ghost" icon={shown ? EyeOff : Eye} loading={busy === "show"} disabled={!!busy} onClick={toggle}>
              {shown ? "Hide" : "Show"}
            </Button>
            <Button size="sm" icon={copied ? Check : Copy} loading={busy === "copy"} disabled={!!busy} onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </span>
        )}
      </td>
    </tr>
  );
}

// ---- Logs -------------------------------------------------------------------------------------------------------------
function LogsTab({ bot }: { bot: BotFull }) {
  const [file, setFile] = useState(0);
  const [lines, setLines] = useState(500);
  const [live, setLive] = useState(true);
  const [wrap, setWrap] = useState(true);
  const [filter, setFilter] = useState("");
  const { data, error, loading, reload } = useApi<{ files: LogFile[]; file: LogFile | null; lines: string[]; missing?: boolean; size?: number; truncated?: boolean }>(
    `/bots/${bot.id}/logs?file=${file}&lines=${lines}`, { interval: live ? 3000 : undefined });
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const shown = useMemo(() => {
    const all = data?.lines || [];
    if (!filter) return all;
    const f = filter.toLowerCase();
    return all.filter((l) => l.toLowerCase().includes(f));
  }, [data, filter]);

  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  const download = () => {
    const blob = new Blob([(data?.lines || []).join("\n")], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${bot.id}-${(data?.file?.name || "log").replace(/[\\/:]/g, "_")}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <Card padded={false}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <Select value={file} onChange={(e) => setFile(Number(e.target.value))} className="w-auto max-w-xs">
          {bot.logFiles.map((f) => <option key={f.index} value={f.index}>{f.name}{f.exists ? ` (${bytes(f.size)})` : " (missing)"}</option>)}
        </Select>
        <Select value={lines} onChange={(e) => setLines(Number(e.target.value))} className="w-auto">
          {[200, 500, 1000, 2000, 5000].map((n) => <option key={n} value={n}>Last {n} lines</option>)}
        </Select>
        <div className="relative min-w-40 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-faint" />
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter lines" className="pl-8" />
        </div>
        <Toggle checked={live} onChange={setLive} label={<span className="text-xs">Live</span>} />
        <Toggle checked={wrap} onChange={setWrap} label={<span className="text-xs">Wrap</span>} />
        <Button size="sm" variant="ghost" icon={RefreshCw} onClick={reload}>Reload</Button>
        <Button size="sm" variant="ghost" icon={Download} onClick={download}>Download</Button>
      </div>
      {error && <ErrorBox error={error} className="m-3" />}
      <div className="relative">
        <div ref={box} onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }} className={cx("h-[60vh] overflow-auto bg-bg p-3 font-mono text-[12px] leading-5", wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre")}>
          {loading && !data ? <span className="text-faint">Loading…</span>
            : data?.missing ? <span className="text-faint">This file doesn't exist yet.</span>
            : shown.length ? shown.map((l, i) => (
              <div key={i} className={cx(
                /\b(error|exception|traceback|fatal|failed)\b/i.test(l) ? "text-[#f87171]" : /\b(warn|warning)\b/i.test(l) ? "text-[#fbbf24]" : "text-fg/80",
              )}>{l || " "}</div>
            )) : <span className="text-faint">{filter ? "No lines match." : "Empty."}</span>}
        </div>
        <button onClick={() => { stick.current = true; box.current?.scrollTo({ top: box.current.scrollHeight }); }}
          className="absolute bottom-3 right-5 rounded-lg border border-line-2 bg-panel-2 p-2 text-dim shadow-lg transition-colors hover:border-white/20 hover:text-fg" title="Jump to the end">
          <ArrowDownToLine className="size-4" />
        </button>
      </div>
      <div className="flex justify-between border-t border-line px-3 py-2 text-[11px] text-faint">
        <span className="truncate font-mono">{data?.file?.path}</span>
        <span>{data?.file?.modified ? `updated ${ago(data.file.modified)}` : ""}</span>
      </div>
    </Card>
  );
}

// ---- GitHub -----------------------------------------------------------------------------------------------------------
interface Commit { hash: string; short: string; subject: string; author: string; date: number }
interface GitData { info: GitInfo; history: Commit[]; incoming: Commit[]; localChanges: string[]; fetchError: string | null }

function CommitList({ commits, repo, highlight }: { commits: Commit[]; repo?: string | null; highlight?: boolean }) {
  return (
    <ul className="divide-y divide-line">
      {commits.map((c) => (
        <li key={c.hash} className="flex items-center gap-3 px-5 py-2.5 text-sm">
          <GitCommitHorizontal className={cx("size-4 shrink-0", highlight ? "text-accent-2" : "text-faint")} />
          <div className="min-w-0 flex-1">
            <div className="truncate">{c.subject}</div>
            <div className="text-xs text-dim">{c.author} · {ago(c.date)}</div>
          </div>
          {repo ? (
            <a href={`https://github.com/${repo}/commit/${c.hash}`} target="_blank" rel="noreferrer" className="font-mono text-xs text-dim transition-colors hover:text-accent-2">{c.short}</a>
          ) : <span className="font-mono text-xs text-dim">{c.short}</span>}
        </li>
      ))}
    </ul>
  );
}

function GitTab({ bot, reload }: { bot: BotFull; reload: () => void }) {
  const [fetchNow, setFetchNow] = useState(false);
  const { data, error, loading, reload: reloadGit } = useApi<GitData>(`/bots/${bot.id}/git${fetchNow ? "?fetch=1" : ""}`);
  const isOwner = useCan("owner");
  const canAdmin = useCan("admin");
  const confirm = useConfirm();
  const toast = useToast();
  const { run, busy, console } = useBotJob(() => { reload(); reloadGit(); });
  const [linkOpen, setLinkOpen] = useState(false);

  const info = data?.info || bot.git;
  if (!info) return null;

  if (!info.isRepo) {
    return (
      <>
        <Card>
          <Empty icon={Github} title="Not linked to GitHub"
            action={isOwner ? <Button variant="primary" icon={Link2} onClick={() => setLinkOpen(true)}>Link repository</Button> : undefined}>
            This folder isn't a git repository yet. Link it to a GitHub repo to see commits, update from the panel and deploy on push.
            Your files on the VPS (.env, data, node_modules) are left exactly as they are.
          </Empty>
        </Card>
        <LinkModal open={linkOpen} onClose={() => setLinkOpen(false)} bot={bot} run={run} />
        {console}
      </>
    );
  }

  const repo = info.repo;
  async function force() {
    if (!(await confirm({
      title: "Force update?", danger: true, confirmLabel: "Replace with GitHub's version", typeToConfirm: bot.id,
      body: <>Every change made directly on the VPS to files tracked in git is thrown away and replaced with <b className="text-fg">{repo}</b> ({info!.wantBranch}). Untracked files like <Code>.env</Code> stay.</>,
    }))) return;
    run(bot, "update", { force: true });
  }

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        {(error || data?.fetchError) && (
          <Notice tone="warn" icon={AlertTriangle}>
            Couldn't check GitHub: {data?.fetchError || error?.message}
            {/not found|authentication|403|could not read/i.test(data?.fetchError || "") && (
              <div className="mt-1 text-xs text-dim">If the repository is private, put a GitHub token in <Code>GITHUB_TOKEN</Code> in the panel's <Code>.env</Code> on the VPS and restart the panel.</div>
            )}
          </Notice>
        )}
        <Card title={<span className="flex items-center gap-2">New on GitHub {!!data?.incoming.length && <Badge tone="accent">{data.incoming.length}</Badge>}</span>}
          subtitle={info.fetchedAt ? `Checked ${ago(info.fetchedAt)}` : "Not checked from the panel yet"} padded={false}
          actions={<Button size="sm" icon={RefreshCw} loading={loading && fetchNow} onClick={() => (fetchNow ? reloadGit() : setFetchNow(true))}>Check now</Button>}>
          {data?.incoming.length ? <CommitList commits={data.incoming} repo={repo} highlight /> : (
            <div className="px-5 py-6 text-center text-sm text-dim">{loading && !data ? "Loading…" : "Up to date with GitHub."}</div>
          )}
          {canAdmin && !!data?.incoming.length && (
            <div className="flex flex-wrap gap-2 border-t border-line px-5 py-3">
              <Button variant="primary" icon={CloudDownload} loading={busy === "update"} disabled={!!bot.job} onClick={() => run(bot, "update")}>Update now</Button>
            </div>
          )}
        </Card>
        <Card title="On the VPS" subtitle="Latest commits in the bot folder" padded={false}>
          {data ? <CommitList commits={data.history} repo={repo} /> : <Loading />}
        </Card>
        {!!data?.localChanges.length && (
          <Card title="Edited on the VPS" subtitle="Tracked files changed directly on the server. An update stops if GitHub changes the same files." padded={false}>
            <ul className="max-h-64 overflow-auto px-5 py-3 font-mono text-xs text-dim">
              {data.localChanges.map((l) => <li key={l} className="py-0.5">{l}</li>)}
            </ul>
          </Card>
        )}
      </div>

      <div className="space-y-6">
        <Card title="Repository" icon={Github}>
          <dl className="space-y-3 text-sm">
            <div><dt className="text-[12.5px] text-faint">Repository</dt><dd className="mt-0.5">
              {repo ? <a className="inline-flex items-center gap-1 font-medium transition-colors hover:text-accent-2" href={`https://github.com/${repo}`} target="_blank" rel="noreferrer">{repo}<ExternalLink className="size-3.5" /></a> : <span className="text-dim">{info.remote || "no remote"}</span>}
            </dd></div>
            <div><dt className="text-[12.5px] text-faint">Branch</dt><dd className="mt-0.5 flex items-center gap-1.5 font-mono text-xs"><GitBranch className="size-3.5 text-faint" />{info.branch}{info.branch !== info.wantBranch && <Badge tone="warn">panel follows {info.wantBranch}</Badge>}</dd></div>
            <div><dt className="text-[12.5px] text-faint">Running commit</dt><dd className="mt-0.5"><span className="font-mono text-xs">{shortSha(info.commit?.hash)}</span> <span className="text-dim">{info.commit?.subject}</span></dd></div>
            <div className="flex gap-2">
              {info.behind != null && <Badge tone={info.behind ? "accent" : "ok"}>{info.behind ? `${info.behind} behind` : "up to date"}</Badge>}
              {!!info.ahead && <Badge tone="warn">{info.ahead} local commit{info.ahead === 1 ? "" : "s"}</Badge>}
              {!!info.dirty && <Badge tone="warn">{plural(info.dirty, "edited file")}</Badge>}
            </div>
          </dl>
          {canAdmin && (
            <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-4">
              <Button size="sm" icon={CloudDownload} loading={busy === "update"} disabled={!!bot.job} onClick={() => run(bot, "update")}>Update</Button>
              {isOwner && <Button size="sm" variant="danger" icon={Zap} disabled={!!bot.job} onClick={force}>Force update</Button>}
              {isOwner && <Button size="sm" variant="ghost" icon={Link2} onClick={() => setLinkOpen(true)}>Change repo</Button>}
            </div>
          )}
        </Card>
        <AutoDeployCard bot={bot} reload={reload} onError={(m) => toast("error", m)} />
      </div>
      <LinkModal open={linkOpen} onClose={() => setLinkOpen(false)} bot={bot} run={run} />
      {console}
    </div>
  );
}

function LinkModal({ open, onClose, bot, run }: { open: boolean; onClose: () => void; bot: BotFull; run: ReturnType<typeof useBotJob>["run"] }) {
  const [repo, setRepo] = useState(bot.git?.repo || "");
  const [branch, setBranch] = useState(bot.git?.wantBranch || "main");
  const { data } = useApi<{ repos: { fullName: string; private: boolean; defaultBranch: string }[]; tokenSet: boolean }>(open ? "/github/repos" : null);
  const notRepo = !bot.git?.isRepo;
  return (
    <Modal open={open} onClose={onClose} title={notRepo ? "Link to a GitHub repository" : "Change repository"}
      footer={<>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" icon={Link2} disabled={!repo.trim()} onClick={() => { onClose(); run(bot, "link", { repo, branch }, `/bots/${bot.id}/link`); }}>Link</Button>
      </>}>
      <div className="space-y-4">
        {data?.repos?.length ? (
          <Field label="Your repositories">
            <Select value={repo} onChange={(e) => {
              setRepo(e.target.value);
              const r = data.repos.find((x) => x.fullName === e.target.value);
              if (r) setBranch(r.defaultBranch);
            }}>
              <option value="">Pick one…</option>
              {data.repos.map((r) => <option key={r.fullName} value={r.fullName}>{r.fullName}{r.private ? " (private)" : ""}</option>)}
            </Select>
          </Field>
        ) : null}
        <Field label="Repository" hint="owner/name or a https://github.com/… link">
          <Input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="knowntracers/my-bot" />
        </Field>
        <Field label="Branch"><Input value={branch} onChange={(e) => setBranch(e.target.value)} /></Field>
        <Notice tone="info">
          {notRepo
            ? <>The folder becomes a git repository pointing at GitHub's branch. <b>No file on the VPS is changed or deleted</b>: files that differ from GitHub show as "edited" until you run an update.</>
            : <>Only the remote changes. Files stay as they are until the next update.</>}
          {" "}For a private repo the panel needs <Code>GITHUB_TOKEN</Code> in its <Code>.env</Code>.
        </Notice>
      </div>
    </Modal>
  );
}

function AutoDeployCard({ bot, reload, onError }: { bot: BotFull; reload: () => void; onError: (m: string) => void }) {
  const canAdmin = useCan("admin");
  const isOwner = useCan("owner");
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const { data: hook } = useApi<{ url: string; secretSet: boolean; secret: string | null; tokenSet: boolean }>(isOwner ? `/bots/${bot.id}/webhook` : null);
  const [showManual, setShowManual] = useState(false);

  async function toggle(v: boolean) {
    setSaving(true);
    try {
      const r = await patch<{ webhook: { ok: boolean; error?: string; manual?: boolean } | null }>(`/bots/${bot.id}/settings`, { autoDeploy: v });
      if (v && r.webhook?.ok) toast("success", "Auto-deploy on: GitHub will notify the panel on every push.");
      else if (v && r.webhook?.manual) { toast("info", "Auto-deploy on. Add the webhook on GitHub (see below)."); setShowManual(true); }
      else if (v && r.webhook?.error) onError(`Auto-deploy is on, but the webhook couldn't be created: ${r.webhook.error}`);
      reload();
    } catch (e: any) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="Deploy on push" icon={Webhook}>
      <Toggle checked={bot.settings.autoDeploy} disabled={!canAdmin || saving} onChange={toggle}
        label="Update automatically"
        description={`When someone pushes to ${bot.settings.repo || bot.git?.repo || "the repo"} (${bot.settings.branch || bot.git?.wantBranch}), pull it and restart.`} />
      {bot.settings.autoDeploy && (
        <div className="mt-3 text-xs text-dim">
          {bot.settings.webhookId ? <span className="flex items-center gap-1.5 text-ok"><Webhook className="size-3.5" />Webhook #{bot.settings.webhookId} is set up on GitHub</span>
            : <span className="flex items-center gap-1.5 text-warn"><AlertTriangle className="size-3.5" />No webhook made by the panel yet</span>}
        </div>
      )}
      {isOwner && hook && (bot.settings.autoDeploy || showManual) && (
        <div className="mt-4 border-t border-line pt-4">
          <button className="text-xs font-medium text-dim transition-colors hover:text-fg" onClick={() => setShowManual(!showManual)}>
            {showManual ? "Hide" : "Show"} manual webhook setup
          </button>
          {showManual && (
            <div className="mt-3 space-y-3 text-xs text-dim">
              <p>GitHub → {bot.settings.repo || "repo"} → Settings → Webhooks → Add webhook:</p>
              <div><div className="mb-1 text-faint">Payload URL</div><div className="flex items-center gap-1"><Code className="truncate">{hook.url}</Code><CopyButton text={hook.url} label="" /></div></div>
              <div><div className="mb-1 text-faint">Content type</div><Code>application/json</Code></div>
              <div><div className="mb-1 text-faint">Secret</div>
                {hook.secret ? <div className="flex items-center gap-1"><Code>••••••••••••</Code><CopyButton text={hook.secret} label="Copy secret" /></div>
                  : <span className="text-warn">Set GITHUB_WEBHOOK_SECRET in the panel's .env first.</span>}
              </div>
              <div><div className="mb-1 text-faint">Events</div>Just the push event</div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

// ---- History ----------------------------------------------------------------------------------------------------------
function HistoryTab({ history }: { history: JobRow[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const canAdmin = useCan("admin");
  const { data } = useApi<{ job: any }>(open != null ? `/history/${open}` : null);
  if (!history.length) return <Card><Empty icon={FileText} title="Nothing has been run yet">Starts, stops, restarts, updates and links appear here.</Empty></Card>;
  return (
    <Card padded={false}>
      <div className={table.wrap}>
        <table className={table.table}>
          <thead><tr>{["Action", "Status", "By", "Commit", "Started", "Took"].map((h) => <th key={h} className={table.th}>{h}</th>)}</tr></thead>
          <tbody>
            {history.map((j) => (
              <tr key={j.id} className={cx(table.tr, canAdmin && "cursor-pointer")} onClick={() => canAdmin && setOpen(j.id)}>
                <td className={cx(table.td, "font-medium")}>{j.action === "command" && j.detail ? <code className="font-mono text-xs">{j.detail}</code> : j.action === "restart-part" ? `Restart ${j.detail || "part"}` : <span className="capitalize">{j.action}</span>}{j.trigger === "webhook" && <Badge tone="info" className="ml-2">push</Badge>}</td>
                <td className={table.td}><JobBadge status={j.status} />{j.error && <div className="mt-1 max-w-xs truncate text-xs text-bad">{j.error}</div>}</td>
                <td className={cx(table.td, "text-dim")}>{j.username || "—"}</td>
                <td className={cx(table.td, "font-mono text-xs text-dim")}>{j.commit_to ? `${shortSha(j.commit_from)} → ${shortSha(j.commit_to)}` : "—"}</td>
                <td className={cx(table.td, "text-dim whitespace-nowrap")} title={dateTime(j.started_at)}>{ago(j.started_at)}</td>
                <td className={cx(table.td, "num text-dim")}>{j.finished_at ? duration(j.finished_at - j.started_at) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal open={open != null} onClose={() => setOpen(null)} title="Output" size="lg">
        {data?.job ? (
          <pre className="max-h-[60vh] overflow-auto rounded-lg border border-line bg-bg p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap break-words text-fg/85">{data.job.log || "(no output saved)"}</pre>
        ) : <Loading />}
      </Modal>
    </Card>
  );
}

// ---- Settings ---------------------------------------------------------------------------------------------------------
function SettingsTab({ bot, reload }: { bot: BotFull; reload: () => void }) {
  const canAdmin = useCan("admin");
  const toast = useToast();
  const [notes, setNotes] = useState(bot.settings.notes);
  const [saving, setSaving] = useState(false);
  async function save(body: Record<string, unknown>) {
    setSaving(true);
    try {
      await patch(`/bots/${bot.id}/settings`, body);
      toast("success", "Saved");
      reload();
    } catch (e: any) {
      toast("error", e.message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card title="Alerts" icon={Bell}>
        <Toggle checked={bot.settings.alerts} disabled={!canAdmin || saving} onChange={(v) => save({ alerts: v })}
          label="Alert when this bot goes down"
          description="Posts to the Discord webhook from Settings when it stops or partly stops without anyone using the panel, and again when it's back." />
      </Card>
      <Card title="Notes" subtitle="Shared with the team">
        <Textarea value={notes} disabled={!canAdmin} onChange={(e) => setNotes(e.target.value)} rows={5} placeholder="Anything the team should know about this bot" />
        {canAdmin && <div className="mt-3 flex justify-end"><Button variant="primary" icon={Save} loading={saving} disabled={notes === bot.settings.notes} onClick={() => save({ notes })}>Save notes</Button></div>}
      </Card>
      <Card title="On the VPS" subtitle="Set in bots.json in the panel folder" className="lg:col-span-2">
        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <div><dt className="text-[12.5px] text-faint">Folder</dt><dd className="mt-0.5 font-mono text-xs">{bot.path}</dd></div>
          <div><dt className="text-[12.5px] text-faint">Actions</dt><dd className="mt-1 flex flex-wrap gap-1">{bot.actions.map((a) => <Badge key={a}>{a}</Badge>)}</dd></div>
          <div className="sm:col-span-2"><dt className="text-[12.5px] text-faint">Log files</dt>
            <dd className="mt-1 space-y-0.5">{bot.logFiles.map((f) => <div key={f.index} className="font-mono text-xs text-dim">{f.path} {!f.exists && <span className="text-warn">(missing)</span>}</div>)}</dd></div>
        </dl>
      </Card>
    </div>
  );
}
