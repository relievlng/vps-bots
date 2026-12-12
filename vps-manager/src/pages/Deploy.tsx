import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, CircleDot, CloudUpload, FolderGit2, History, Info, KeyRound, RefreshCw, Rocket, Terminal, Truck, Undo2, XCircle } from "lucide-react";
import { Github } from "../components/GithubIcon";
import { api, post, useApi } from "../lib/api";
import { useCan } from "../lib/session";
import { useConfirm, useToast } from "../components/feedback";
import { Badge, Button, Card, Code, CopyButton, Empty, ErrorBox, JobBadge, Loading, Modal, Notice, PageHeader, Toggle, cx, table } from "../components/ui";
import { JobConsole } from "../components/JobConsole";
import { ago, bytes, dateTime, plural } from "../lib/format";
import { Rise } from "./subs/shared";

interface Commit { sha: string; short: string; subject: string; author: string; date: number }
interface Part {
  id: string; name: string; folder: string; path: string; panelBot: string | null; website: boolean; exists: boolean;
  files: number; modified: number; added: number; deleted: number; sample: string[]; incoming: number;
}
interface RepoStatus {
  error?: string; repo: string; branch: string; folder: string; key: boolean; remote: string; head: Commit | null; origin: Commit | null;
  ahead: number; behind: number; diverged: boolean; fetchError: string | null; incoming: Commit[]; parts: Part[]; at: string;
}
interface JobSummary { id: string; action: string; status: string; meta: any; startedAt: number; finishedAt: number | null; error: string | null }
interface MoveStep { at: number; kind: "step" | "ok" | "warn" | "error" | "info"; text: string }
interface Move {
  id: string; state: string; createdAt: number; by: string; expiresAt: number; host: string | null; ip: string | null; os: string | null;
  test: boolean; claimedAt: number | null; error: string | null; progress: MoveStep[]; doneAt: number | null;
  kit: { size: number; downloads: number } | null; before: { running: string[]; tasks: number; tunnelsOff: boolean } | null;
}
interface DeployData {
  repo: RepoStatus | null; repoDir: string; available: boolean; job: { id: string; action: string; startedAt: number } | null;
  jobs: JobSummary[]; move: Move | null; bots: { id: string; name: string }[];
}

const ACTION: Record<string, string> = {
  save: "Save to GitHub", redeploy: "Redeploy", handover: "Hand over to the new VPS", undo: "Undo the move", "tunnels-off": "Tunnels off here",
};
const MOVING = ["waiting", "claimed", "ready", "handover", "kit-ready", "restoring", "failed"];

export function DeployPage() {
  const isOwner = useCan("owner");
  const toast = useToast();
  const confirm = useConfirm();
  // the repo's status is slow to work out: loaded once and after each job; the rest is polled
  const full = useApi<DeployData>(isOwner ? "/deploy" : null);
  const [fast, setFast] = useState(false);
  const live = useApi<DeployData>(isOwner ? "/deploy?repo=0" : null, { interval: fast ? 3000 : 20000 });
  const [consoleJob, setConsoleJob] = useState<{ id: string; title: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [redeployOpen, setRedeployOpen] = useState(false);
  const [restartAll, setRestartAll] = useState(false);
  const [command, setCommand] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  // every 3 s while something is happening (a job, a move), otherwise every 20 s
  const now = live.data ?? full.data;
  const wantFast = !!now && (!!now.job || (!!now.move && MOVING.includes(now.move.state)));
  useEffect(() => setFast(wantFast), [wantFast]);

  if (!isOwner) return <Empty title="Only owners can deploy" />;
  if (full.loading && !full.data) return <Loading label="Checking the repo" />;
  if (full.error && !full.data) return <ErrorBox error={full.error} onRetry={full.reload} />;
  const data = live.data ?? full.data;
  if (!data) return null;
  const repo = full.data?.repo ?? data.repo;
  const move = data.move;
  const moving = !!move && MOVING.includes(move.state);

  async function refresh(fetch = false) {
    try {
      const d = await api<DeployData>(fetch ? "/deploy?fetch=1" : "/deploy");
      full.setData(d);
      live.reload();
    } catch (e: any) {
      toast("error", e.message);
    }
  }

  async function startJob(key: string, title: string, path: string, body: unknown = {}) {
    setBusy(key);
    try {
      const { job } = await post<{ job: { id: string } }>(path, body);
      setConsoleJob({ id: job.id, title });
      live.reload();
    } catch (e: any) {
      toast("error", e.message);
    } finally {
      setBusy(null);
    }
  }

  async function startMove() {
    const ok = await confirm({
      title: "Move every bot to a new VPS?",
      body: <>You get a one-time command to run on the new VPS. Nothing changes here until you click <b>Hand over</b>.</>,
      confirmLabel: "Get the command",
    });
    if (!ok) return;
    setBusy("move");
    try {
      const r = await post<{ command: string }>("/deploy/move");
      setCommand(r.command);
      live.reload();
    } catch (e: any) {
      toast("error", e.message);
    } finally {
      setBusy(null);
    }
  }

  async function cancelMove() {
    if (!(await confirm({ title: "Cancel this move?", body: "The command stops working. Nothing here was changed.", confirmLabel: "Cancel the move", danger: true }))) return;
    try {
      await post("/deploy/move/cancel");
      setCommand(null);
      live.reload();
    } catch (e: any) {
      toast("error", e.message);
    }
  }

  async function handOver() {
    const host = move?.host || "the new VPS";
    const ok = await confirm({
      title: `Hand every bot over to ${host}?`,
      body: (
        <div className="space-y-2">
          <p>Here, this turns off the bots' scheduled tasks, stops every bot, and sends their settings, data, Novel's database
            and the tunnels' credentials to {host}, which then starts everything.</p>
          <p>Once {host} says it's done, this VPS turns its tunnels and this VPS Manager off, so winksleftnut.men and the
            bots' websites point to {host}. Until then you can click <b>Undo</b> to start everything here again.</p>
        </div>
      ),
      confirmLabel: "Hand over",
      danger: true,
      typeToConfirm: "MOVE",
    });
    if (ok) await startJob("handover", ACTION.handover, "/deploy/move/handover");
  }

  async function undoMove() {
    const ok = await confirm({
      title: "Undo the move?",
      body: "This turns the bots' tasks back on here and starts every bot that was running before (and the tunnels, if they were turned off). Stop the bots on the new VPS yourself if it already started them.",
      confirmLabel: "Undo",
      danger: true,
    });
    if (ok) await startJob("undo", ACTION.undo, "/deploy/move/undo");
  }

  const unsaved = repo?.parts?.reduce((n, p) => n + p.modified + p.added + p.deleted, 0) ?? 0;
  const running = data.job;

  return (
    <div className="route-in">
      <PageHeader
        title="Deploy"
        subtitle={<>Every bot's code is in one private GitHub repo{repo?.repo ? <>: <a className="text-accent-2 hover:underline" href={`https://github.com/${repo.repo}`} target="_blank" rel="noreferrer">{repo.repo}</a></> : null}</>}
        actions={<>
          <Button icon={RefreshCw} loading={checking} onClick={async () => { setChecking(true); await refresh(true); setChecking(false); }}>Check GitHub</Button>
          <Button icon={CloudUpload} loading={busy === "save"} disabled={!!running || moving} onClick={() => startJob("save", ACTION.save, "/deploy/save")}>Save to GitHub</Button>
          <Button variant="primary" icon={Rocket} disabled={!!running || moving} onClick={() => { setRestartAll(false); setRedeployOpen(true); }}>Redeploy</Button>
        </>}
      />

      {!data.available && <Notice tone="bad" icon={XCircle} className="mb-5">There's no deploy repo at <Code>{data.repoDir}</Code>.</Notice>}
      {repo?.error && <Notice tone="bad" icon={XCircle} className="mb-5">{repo.error}</Notice>}
      {running && (
        <Notice tone="info" icon={Terminal} className="mb-5">
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex-1">{ACTION[running.action] || running.action} is running (started {ago(running.startedAt)}).</span>
            <Button size="sm" onClick={() => setConsoleJob({ id: running.id, title: ACTION[running.action] || running.action })}>Show output</Button>
          </div>
        </Notice>
      )}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        <Rise i={0} className="xl:col-span-2">
          <Card title="GitHub" icon={Github as any} subtitle={repo?.at ? `Checked ${ago(Date.parse(repo.at))}` : undefined}>
            {repo && !repo.error ? (
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Version label="On this VPS" commit={repo.head} />
                  <Version label={`On GitHub (${repo.branch})`} commit={repo.origin} />
                </div>
                <div className="flex flex-wrap gap-2">
                  {repo.behind > 0 && <Badge tone="info" dot>{plural(repo.behind, "new commit")} on GitHub: Redeploy brings {repo.behind === 1 ? "it" : "them"} here</Badge>}
                  {repo.ahead > 0 && <Badge tone="warn" dot>{plural(repo.ahead, "commit")} here not on GitHub yet</Badge>}
                  {repo.diverged && <Badge tone="warn" dot>GitHub and this VPS both have new commits</Badge>}
                  {unsaved > 0 && <Badge tone="warn" dot>{plural(unsaved, "unsaved change")} in the bots' folders</Badge>}
                  {!repo.behind && !repo.ahead && !unsaved && repo.head && <Badge tone="ok" dot>Up to date: GitHub has exactly what runs here</Badge>}
                  {repo.key ? <Badge tone="neutral"><KeyRound className="size-3" /> Deploy key set</Badge> : <Badge tone="bad"><KeyRound className="size-3" /> No deploy key</Badge>}
                </div>
                {repo.fetchError && <Notice tone="warn" icon={AlertTriangle}>Couldn't reach GitHub: {repo.fetchError}</Notice>}
                {!repo.key && <Notice tone="warn" icon={KeyRound}>Without the deploy key (C:\ProgramData\vps-bots\github-deploy-key) Save and Redeploy can't reach GitHub.</Notice>}
                {repo.incoming?.length > 0 && (
                  <div>
                    <div className="mb-2 text-[12.5px] font-medium text-faint">New on GitHub</div>
                    <ul className="space-y-1.5">
                      {repo.incoming.slice(0, 10).map((c) => (
                        <li key={c.sha} className="flex items-baseline gap-2 text-sm">
                          <Code>{c.short}</Code>
                          <span className="min-w-0 flex-1 truncate">{c.subject}</span>
                          <span className="whitespace-nowrap text-xs text-faint">{c.author} · {ago(c.date)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ) : !repo ? <Loading label="Checking the repo" /> : null}
          </Card>
        </Rise>

        <Rise i={1}>
          <Card title="What the buttons do" icon={Info}>
            <div className="space-y-3 text-[13px] text-dim">
              <p><b className="text-fg">Save to GitHub</b> copies every bot's code from its folder here to the repo and pushes it. Bots keep running.</p>
              <p><b className="text-fg">Redeploy</b> saves first, then brings GitHub's newest code into the bots' folders, installs their packages and restarts the bots that changed.</p>
              <p>Settings files (.env), data and databases never go to GitHub. They stay on the VPS, and only a move copies them.</p>
            </div>
          </Card>
        </Rise>

        <Rise i={2} className="xl:col-span-3">
          <Card title="Bots" icon={FolderGit2} padded={false} subtitle={repo?.parts ? `${repo.parts.length} folders in the repo` : undefined}>
            <div className={table.wrap}>
              <table className={table.table}>
                <thead>
                  <tr>
                    <th className={table.th}>Bot</th>
                    <th className={table.th}>Folder here</th>
                    <th className={table.th}>Files</th>
                    <th className={table.th}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(repo?.parts || []).map((p) => {
                    const changes = p.modified + p.added + p.deleted;
                    return (
                      <tr key={p.id} className={table.tr}>
                        <td className={table.td}>
                          <div className="font-medium">{p.name}</div>
                          <div className="text-xs text-faint">{p.folder}/ in the repo</div>
                        </td>
                        <td className={cx(table.td, "font-mono text-[12px] text-dim")}>{p.path}</td>
                        <td className={table.td}>{p.files}</td>
                        <td className={table.td}>
                          <div className="flex flex-wrap gap-1.5">
                            {!p.exists && <Badge tone="bad">Folder missing</Badge>}
                            {p.exists && !changes && !p.incoming && <Badge tone="ok" dot>Saved</Badge>}
                            {changes > 0 && <Badge tone="warn" dot>{plural(changes, "unsaved change")}</Badge>}
                            {p.incoming > 0 && <Badge tone="info" dot>{plural(p.incoming, "file")} changed on GitHub</Badge>}
                          </div>
                          {changes > 0 && (
                            <details className="mt-1.5 text-xs text-dim">
                              <summary className="cursor-pointer select-none text-faint hover:text-dim">Show</summary>
                              <ul className="mt-1 space-y-0.5 font-mono text-[11.5px]">
                                {p.sample.map((s) => <li key={s}>{s}</li>)}
                                {changes > p.sample.length && <li>… and {changes - p.sample.length} more</li>}
                              </ul>
                            </details>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </Rise>

        <Rise i={3} className="xl:col-span-2">
          <MoveCard move={move} command={command} busy={busy} jobRunning={!!running}
            onStart={startMove} onCancel={cancelMove} onHandOver={handOver} onUndo={undoMove} />
        </Rise>

        <Rise i={4}>
          <Card title="Recent" icon={History} padded={false}>
            {data.jobs.length ? (
              <ul>
                {data.jobs.map((j) => (
                  <li key={j.id}>
                    <button className="flex w-full items-center gap-3 border-b border-line px-5 py-3 text-left transition-colors last:border-b-0 hover:bg-white/[0.025]"
                      onClick={() => setConsoleJob({ id: j.id, title: ACTION[j.action] || j.action })}>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{ACTION[j.action] || j.action}</div>
                        <div className="truncate text-xs text-faint">{j.meta?.user || "VPS Manager"} · {ago(j.startedAt)}</div>
                      </div>
                      <JobBadge status={j.status} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : <div className="p-5 text-sm text-dim">Nothing yet.</div>}
          </Card>
        </Rise>
      </div>

      <Modal open={redeployOpen} onClose={() => setRedeployOpen(false)} title="Redeploy every bot from GitHub?"
        footer={<>
          <Button variant="ghost" onClick={() => setRedeployOpen(false)}>Cancel</Button>
          <Button variant="primary" icon={Rocket} loading={busy === "redeploy"} onClick={async () => {
            setRedeployOpen(false);
            await startJob("redeploy", ACTION.redeploy, "/deploy/redeploy", { restartAll });
          }}>Redeploy</Button>
        </>}>
        <div className="space-y-4 text-sm">
          <p className="text-dim">
            Unsaved changes here are saved to GitHub first, so nothing is lost. Then GitHub's newest code goes into the bots'
            folders, their packages are installed, and the bots that got new code restart. Stopped bots stay stopped, and so do
            bots a subscription keeps off.
          </p>
          {repo && !repo.error && (
            <p className="text-dim">{repo.behind ? `${plural(repo.behind, "new commit")} on GitHub right now.` : "GitHub has nothing new right now (click Check GitHub to look again)."}</p>
          )}
          <Toggle checked={restartAll} onChange={setRestartAll} label="Restart every running bot" description="Even the ones whose code didn't change." />
        </div>
      </Modal>

      <JobConsole jobId={consoleJob?.id ?? null} title={consoleJob?.title ?? ""} onClose={() => setConsoleJob(null)} onDone={() => refresh(false)} />
    </div>
  );
}

function Version({ label, commit }: { label: string; commit: Commit | null }) {
  return (
    <div className="rounded-xl border border-line bg-white/[0.02] p-3.5">
      <div className="text-[12px] font-medium text-faint">{label}</div>
      {commit ? (
        <>
          <div className="mt-1 truncate text-sm font-medium" title={commit.subject}>{commit.subject}</div>
          <div className="mt-0.5 text-xs text-dim"><Code>{commit.short}</Code> · {commit.author} · {ago(commit.date)}</div>
        </>
      ) : <div className="mt-1 text-sm text-dim">Nothing yet</div>}
    </div>
  );
}

const STEP_ICON = { step: CircleDot, ok: CheckCircle2, warn: AlertTriangle, error: XCircle, info: Info } as const;
const STEP_TONE = { step: "text-accent-2", ok: "text-ok", warn: "text-[#fbbf24]", error: "text-[#f87171]", info: "text-faint" } as const;

function MoveCard({ move, command, busy, jobRunning, onStart, onCancel, onHandOver, onUndo }: {
  move: Move | null; command: string | null; busy: string | null; jobRunning: boolean;
  onStart: () => void; onCancel: () => void; onHandOver: () => void; onUndo: () => void;
}) {
  const state = move?.state ?? "none";
  const host = move?.host || "the new VPS";
  const open = ["waiting", "claimed", "ready"].includes(state);
  const handingOver = ["handover", "kit-ready", "restoring"].includes(state);
  const canUndo = !!move?.before && ["handover", "kit-ready", "restoring", "failed"].includes(state);
  const fresh = ["none", "cancelled", "undone", "expired", "done"].includes(state);

  return (
    <Card title="Move to a new VPS" icon={Truck}
      subtitle={move && !fresh ? <>Started {ago(move.createdAt)} by {move.by}{move.test ? " (test run)" : ""}</> : undefined}
      actions={<>
        {open && <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>}
        {canUndo && <Button size="sm" variant="danger" icon={Undo2} loading={busy === "undo"} disabled={jobRunning} onClick={onUndo}>Undo</Button>}
      </>}>
      <div className="space-y-4">
        {fresh && (
          <>
            {state === "done" && move && <Notice tone="ok" icon={CheckCircle2}>Moved to {host} {ago(move.doneAt)}. The bots, tunnels and VPS Manager on this VPS are off.</Notice>}
            {state === "undone" && <Notice tone="neutral" icon={Undo2}>The last move was undone: everything runs here.</Notice>}
            {state === "expired" && <Notice tone="neutral" icon={Info}>The last move code expired before it was used.</Notice>}
            <p className="text-sm text-dim">
              Sets up a fresh Windows VPS with every bot and moves them there. You run one command on the new VPS: it installs
              Git, Node.js, Python and cloudflared, gets the code and the bots' packages. Then you click <b className="text-fg">Hand over</b> here:
              the bots stop on this VPS and start on the new one with their settings, data, Novel's database and the website
              tunnels, so no bot ever runs twice.
            </p>
            <Button variant="primary" icon={Truck} loading={busy === "move"} disabled={jobRunning} onClick={onStart}>Move to a new VPS</Button>
          </>
        )}

        {state === "waiting" && (
          command ? (
            <div className="space-y-2">
              <p className="text-sm">On the <b>new</b> VPS, open PowerShell as Administrator and run this. It works once, for an hour.</p>
              <div className="relative rounded-xl border border-line bg-black/40 p-3.5 pr-24">
                <pre className="whitespace-pre-wrap break-all font-mono text-[12px] text-[#bfdbfe]">{command}</pre>
                <div className="absolute right-2 top-2"><CopyButton text={command} /></div>
              </div>
              <p className="text-xs text-faint">It's only shown now. Anyone with it can take this move until a VPS uses it, so keep it to yourself.</p>
            </div>
          ) : (
            <Notice tone="info" icon={Info}>Waiting for the new VPS to run the command (expires {ago(move!.expiresAt)}). The command was only shown once: if you lost it, cancel and start again.</Notice>
          )
        )}

        {state === "claimed" && <Notice tone="info" icon={Terminal}><b>{host}</b> is setting itself up. This takes a few minutes; nothing changes here yet.</Notice>}

        {state === "ready" && (
          <div className="space-y-3">
            <Notice tone="ok" icon={CheckCircle2}><b>{host}</b> has every bot's code and packages and is waiting for the handover.</Notice>
            <Button variant="danger" icon={Truck} loading={busy === "handover"} disabled={jobRunning} onClick={onHandOver}>Hand over to {host}</Button>
          </div>
        )}

        {handingOver && <Notice tone="warn" icon={Truck}>Handing over to <b>{host}</b>: the bots are stopped here. {state === "handover" ? "Packing their settings and data ..." : "The new VPS is starting everything ..."}</Notice>}

        {state === "failed" && (
          <div className="space-y-3">
            <Notice tone="bad" icon={XCircle}>{move?.error || "The move stopped."}</Notice>
            <div className="flex flex-wrap gap-2">
              {!move?.kit && <Button variant="danger" icon={Truck} loading={busy === "handover"} disabled={jobRunning} onClick={onHandOver}>Hand over again</Button>}
            </div>
            <p className="text-xs text-faint">
              {move?.kit ? `Fix the problem on ${host} and run its setup script again (it carries on where it stopped), or click Undo to start everything here again.`
                : "Click Undo to start everything here again, or fix the problem and hand over again."}
            </p>
          </div>
        )}

        {move && (!fresh || state === "done") && move.progress.length > 0 && (
          <div>
            <div className="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-faint">
              Progress{move.host && <span className="font-normal">· {move.host}{move.ip ? ` (${move.ip})` : ""}{move.os ? ` · ${move.os}` : ""}</span>}
            </div>
            <ol className="max-h-80 space-y-1 overflow-y-auto rounded-xl border border-line bg-black/30 p-3 font-mono text-[12px]">
              {move.progress.map((s, i) => {
                const Icon = STEP_ICON[s.kind] || Info;
                return (
                  <li key={i} className="flex gap-2">
                    <span className="shrink-0 text-faint" title={dateTime(s.at)}>{new Date(s.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
                    <Icon className={cx("mt-0.5 size-3.5 shrink-0", STEP_TONE[s.kind])} />
                    <span className={cx("min-w-0 break-words", s.kind === "step" && "text-fg", s.kind === "error" && "text-[#f87171]")}>{s.text}</span>
                  </li>
                );
              })}
            </ol>
            {move.kit && <div className="mt-2 text-xs text-faint">Settings and data packed: {bytes(move.kit.size)}, downloaded {plural(move.kit.downloads, "time")}.</div>}
          </div>
        )}
      </div>
    </Card>
  );
}
