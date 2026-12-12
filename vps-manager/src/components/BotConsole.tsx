// Live console for a bot: its log files and the panel's own actions as they happen, with a command box underneath.
// The server streams it as Server-Sent Events (GET /api/bots/:id/console); commands go to POST /api/bots/:id/command.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDownToLine, ChevronRight, Download, Maximize2, Minimize2, Pause, Play, Search, Trash2, WrapText, X } from "lucide-react";
import { BASE, post } from "../lib/api";
import { bytes, duration, pct, uptime } from "../lib/format";
import { useCan, type Bot, type Component, type Job } from "../lib/session";
import { useConfirm } from "./feedback";
import { cx } from "./ui";

export interface LiveState {
  state: Bot["state"]; components: Component[]; memory: number; cpu: number; startedAt: number | null; job: Job | null;
}
interface Line { id: number; s: string; t: string; k?: "cmd" | "sys" | "err" | "ok" }
interface Command { usage: string; description: string; level: "viewer" | "admin" | "owner" }
interface JobEvent { id: string; action: string; status: string; user: string | null; command: string | null; startedAt: number; finishedAt: number | null; error: string | null }
type Status = "connecting" | "live" | "reconnecting" | "closed";

const KEEP_LINES = 5000;
const SHOW_LINES = 2000;
// Label colours for the log files, assigned in order. Blues and greys only, so that amber, red and green keep their
// meaning (warning, error, done). The text itself stays in the normal text colours.
const SOURCE_COLORS = ["#60a5fa", "#a1a1aa", "#7dd3fc", "#cbd5e1", "#93c5fd"];
const POWER = ["start", "stop", "restart", "update"];

let nextId = 1;
const line = (t: string, s = "panel", k?: Line["k"]): Line => ({ id: nextId++, s, t, k });

function lineClass(l: Line) {
  if (l.k === "cmd") return "text-accent-2 font-medium";
  if (l.k === "sys") return "text-faint italic";
  if (l.k === "err") return "text-[#f87171]";
  if (l.k === "ok") return "text-[#4ade80]";
  if (/\b(error|exception|traceback|fatal|critical|failed)\b/i.test(l.t)) return "text-[#f87171]";
  if (/\b(warn|warning)\b/i.test(l.t)) return "text-[#fbbf24]";
  return l.s === "panel" ? "text-fg" : "text-fg/75";
}

function highlight(text: string, q: string): ReactNode {
  if (!q) return text || " ";
  const out: ReactNode[] = [];
  const lower = text.toLowerCase();
  let i = 0;
  for (let at = lower.indexOf(q); at >= 0; at = lower.indexOf(q, i)) {
    out.push(text.slice(i, at), <mark key={at} className="rounded-sm bg-accent/50 text-fg">{text.slice(at, at + q.length)}</mark>);
    i = at + q.length;
  }
  out.push(text.slice(i));
  return out;
}

export function BotConsole({ bot, onState }: { bot: Bot; onState?: (s: LiveState) => void }) {
  const isOwner = useCan("owner");
  const confirm = useConfirm();
  const [status, setStatus] = useState<Status>("connecting");
  const [attempt, setAttempt] = useState(0);
  const [sources, setSources] = useState<string[]>([]);
  const [commands, setCommands] = useState<Command[]>([]);
  const [source, setSource] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [wrap, setWrap] = useState(true);
  const [paused, setPaused] = useState(false);
  const [follow, setFollow] = useState(true);
  const [full, setFull] = useState(false);
  const [version, setVersion] = useState(0);
  const lines = useRef<Line[]>([]);
  const held = useRef<Line[]>([]); // arrived while paused
  const pausedRef = useRef(false);
  const live = useRef<LiveState | null>(null);
  const frame = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const onStateRef = useRef(onState);
  onStateRef.current = onState;

  const refresh = () => {
    if (!frame.current) frame.current = requestAnimationFrame(() => { frame.current = 0; setVersion((v) => v + 1); });
  };
  const add = (more: Line[], force = false) => {
    if (pausedRef.current && !force) {
      held.current.push(...more);
      if (held.current.length > KEEP_LINES) held.current.splice(0, held.current.length - KEEP_LINES);
    } else {
      lines.current.push(...more);
      if (lines.current.length > KEEP_LINES) lines.current.splice(0, lines.current.length - KEEP_LINES);
    }
    refresh();
  };
  const say = (t: string, k: Line["k"] = "sys") => add([line(t, "panel", k)], true);

  // ---- the stream ----
  useEffect(() => {
    setStatus("connecting");
    const es = new EventSource(`${BASE}api/bots/${bot.id}/console`);
    const data = (e: Event) => JSON.parse((e as MessageEvent).data);
    es.addEventListener("hello", (e) => {
      const h = data(e);
      setSources(h.sources || []);
      setCommands(h.commands || []);
    });
    es.addEventListener("backlog", (e) => {
      lines.current = (data(e) as { s: string; t: string }[]).map((l) => line(l.t, l.s));
      held.current = [];
      lines.current.push(line(`Live: following ${bot.name}. Type help to see what you can run.`, "panel", "sys"));
      setStatus("live");
      refresh();
    });
    es.addEventListener("lines", (e) => add((data(e) as { s: string; t: string }[]).map((l) => line(l.t, l.s))));
    es.addEventListener("state", (e) => {
      live.current = data(e);
      onStateRef.current?.(live.current!);
    });
    es.addEventListener("job", (e) => {
      const j: JobEvent = data(e);
      const what = j.command || j.action;
      if (j.status === "running") add([line(`› ${what}${j.user ? `   (${j.user})` : ""}`, "panel", "cmd")], true);
      else if (j.status === "success") add([line(`✓ ${what} done${j.finishedAt ? ` in ${duration(j.finishedAt - j.startedAt)}` : ""}`, "panel", "ok")], true);
      else add([line(`✗ ${what} failed${j.error ? `: ${j.error}` : ""}`, "panel", "err")], true);
    });
    es.onopen = () => setStatus("live");
    es.onerror = () => setStatus(es.readyState === EventSource.CLOSED ? "closed" : "reconnecting");
    return () => es.close();
  }, [bot.id, attempt]);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  // ---- what's shown ----
  const q = search.trim().toLowerCase();
  const shown = useMemo(() => {
    let list = lines.current;
    if (source) list = list.filter((l) => l.s === source || l.k);
    if (q) list = list.filter((l) => l.t.toLowerCase().includes(q));
    return list.slice(-SHOW_LINES);
  }, [version, source, q]);

  const colorOf = useMemo(() => {
    const m = new Map<string, string>();
    sources.filter((s) => s !== "panel").forEach((s, i) => m.set(s, SOURCE_COLORS[i % SOURCE_COLORS.length]));
    return m;
  }, [sources]);
  const showTags = !source && sources.length > 2;

  useLayoutEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown, follow, wrap, full]);

  function togglePause() {
    const next = !paused;
    pausedRef.current = next;
    setPaused(next);
    if (!next && held.current.length) {
      add(held.current.splice(0), true);
    }
  }

  function download() {
    const text = lines.current.map((l) => (showTags || l.s === "panel" ? `[${l.s}] ${l.t}` : l.t)).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    a.download = `${bot.id}-console-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // ---- commands ----
  async function run(input: string) {
    const text = input.trim().replace(/\s+/g, " ");
    if (!text) return;
    const word = text.split(" ")[0].toLowerCase();

    if (word === "clear" || word === "cls") {
      lines.current = [];
      held.current = [];
      refresh();
      return;
    }
    if (word === "help" || word === "?") {
      say(`› ${text}`, "cmd");
      const width = Math.max(...commands.map((c) => c.usage.length));
      say(`What you can type in ${bot.name}'s console:`, undefined);
      for (const c of commands) {
        const locked = c.level === "owner" && !isOwner;
        add([line(`  ${c.usage.padEnd(width)}   ${c.description}${c.level === "owner" ? (locked ? "  (owners only)" : "  (owner)") : ""}`, "panel")], true);
      }
      return;
    }
    if (word === "status") {
      say(`› ${text}`, "cmd");
      const s = live.current;
      if (!s) return say("No status yet, the console is still connecting.");
      say(`${bot.name}: ${s.state}${s.state !== "stopped" ? ` · ${bytes(s.memory)} · CPU ${pct(s.cpu)} · up ${uptime(s.startedAt)}` : ""}${s.job ? ` · ${s.job.action} running` : ""}`, s.state === "running" ? "ok" : s.state === "stopped" ? "err" : undefined);
      for (const c of s.components) {
        add([line(`  ${c.running ? "●" : "○"} ${c.name}: ${c.running ? `PID ${c.pids.join(", ")} · ${bytes(c.memory)} · up ${uptime(c.startedAt)}` : "not running"}${c.optional ? " (optional)" : ""}`, "panel", c.running ? undefined : "sys")], true);
      }
      return;
    }

    try {
      if (POWER.includes(word)) {
        if (text.includes(" ")) throw new Error(`just type ${word}`);
        if (!bot.actions.includes(word)) throw new Error(`${bot.name} can't ${word}${word === "update" ? " (it isn't linked to GitHub)" : ""}`);
        const service = bot.kind === "service";
        if (word === "stop" && !(await confirm({ title: `Stop ${bot.name}?`, danger: true, confirmLabel: "Stop", body: `It stays stopped until you start it again.${service ? " Players on the server are disconnected." : ""}` }))) return;
        if (word === "restart" && service && !(await confirm({ title: `Restart ${bot.name}?`, danger: true, confirmLabel: "Restart", body: "Everyone on the server is disconnected while it restarts." }))) return;
        if (word === "update" && !(await confirm({ title: `Update ${bot.name}?`, confirmLabel: "Update", body: `Pulls the latest code from ${bot.git?.repo || "GitHub"}${service ? "" : " and restarts it if it's running"}.` }))) return;
        await post(`/bots/${bot.id}/actions/${word}`);
      } else {
        await post(`/bots/${bot.id}/command`, { command: text });
      }
      // what it prints arrives through the stream
    } catch (e: any) {
      say(`› ${text}`, "cmd");
      say(`✗ ${e.message}`, "err");
    }
  }

  const dot = status === "live" ? "bg-ok dot-on" : status === "closed" ? "bg-bad" : "bg-warn";
  const label = status === "live" ? "Live" : status === "connecting" ? "Connecting…" : status === "reconnecting" ? "Reconnecting…" : "Disconnected";

  return (
    <div className={cx("flex flex-col overflow-hidden border border-line bg-panel", full ? "fixed inset-0 z-50 rounded-none" : "rounded-xl")}>
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <span className="flex items-center gap-2 rounded-full border border-line px-2.5 py-1 text-xs font-medium">
          <span className={cx("inline-block size-2 rounded-full", dot)} />{label}
        </span>
        {status === "closed" && (
          <button className="text-xs font-medium text-accent-2 hover:underline" onClick={() => setAttempt((a) => a + 1)}>Reconnect</button>
        )}
        {sources.length > 2 && (
          <div className="flex flex-wrap items-center gap-1">
            <SourceChip active={!source} onClick={() => setSource(null)}>All</SourceChip>
            {sources.map((s) => (
              <SourceChip key={s} active={source === s} onClick={() => setSource(source === s ? null : s)} color={s === "panel" ? undefined : colorOf.get(s)}>
                {s === "panel" ? "Panel actions" : s}
              </SourceChip>
            ))}
          </div>
        )}
        <div className="ml-auto flex items-center gap-1">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search"
              className="h-7 w-36 rounded-lg border border-line bg-white/[0.03] pl-7 pr-6 text-xs outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-faint hover:border-line-2 focus:border-accent focus:ring-[3px] focus:ring-accent/25 sm:w-48" />
            {search && <button className="absolute right-1.5 top-1/2 -translate-y-1/2 text-faint transition-colors hover:text-fg" onClick={() => setSearch("")} aria-label="Clear search"><X className="size-3.5" /></button>}
          </div>
          <ToolButton icon={paused ? Play : Pause} label={paused ? `Resume${held.current.length ? ` (${held.current.length} new)` : ""}` : "Pause"} onClick={togglePause} active={paused} />
          <ToolButton icon={WrapText} label={wrap ? "Don't wrap lines" : "Wrap lines"} onClick={() => setWrap(!wrap)} active={wrap} />
          <ToolButton icon={Trash2} label="Clear" onClick={() => run("clear")} />
          <ToolButton icon={Download} label="Download" onClick={download} />
          <ToolButton icon={full ? Minimize2 : Maximize2} label={full ? "Exit full screen" : "Full screen"} onClick={() => setFull(!full)} />
        </div>
      </div>

      {/* output */}
      <div className="relative min-h-0 flex-1">
        <div ref={box}
          onScroll={(e) => {
            const el = e.currentTarget;
            const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            if (atEnd !== follow) setFollow(atEnd);
          }}
          className={cx(
            "overflow-auto bg-black px-3 py-2 font-mono text-[12.5px] leading-[1.55]",
            full ? "h-full" : "h-[calc(100vh-24rem)] min-h-[380px]",
            wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
          )}>
          {status === "connecting" && !shown.length && <div className="text-faint">Connecting to {bot.name}…</div>}
          {shown.map((l) => (
            <div key={l.id} className={cx("flex gap-2", lineClass(l))}>
              {showTags && !l.k && l.s !== "panel" && (
                <span className="w-24 shrink-0 select-none truncate text-[11px] leading-[1.75]" style={{ color: colorOf.get(l.s) }} title={l.s}>
                  {l.s.replace(/\.(log|txt)$/i, "")}
                </span>
              )}
              <span className="min-w-0 flex-1">{highlight(l.t, q)}</span>
            </div>
          ))}
          {q && !shown.length && <div className="text-faint">No lines match “{search}”.</div>}
        </div>
        {!follow && (
          <button onClick={() => { setFollow(true); box.current?.scrollTo({ top: box.current.scrollHeight }); }}
            className="btn-primary fade-in absolute bottom-3 right-5 flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium shadow-lg! transition-colors">
            <ArrowDownToLine className="size-3.5" />Jump to latest
          </button>
        )}
      </div>

      <CommandBar bot={bot} commands={commands} isOwner={isOwner} onRun={run} disabled={status === "closed"} />
    </div>
  );
}

function SourceChip({ active, onClick, color, children }: { active: boolean; onClick: () => void; color?: string; children: ReactNode }) {
  return (
    <button onClick={onClick}
      className={cx("flex items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[11px] transition-colors",
        active ? "bg-white/[0.08] text-fg" : "text-dim hover:bg-white/[0.05] hover:text-fg")}>
      {color && <span className="inline-block size-1.5 rounded-full" style={{ background: color }} />}
      {children}
    </button>
  );
}

function ToolButton({ icon: Icon, label, onClick, active }: { icon: typeof Play; label: string; onClick: () => void; active?: boolean }) {
  return (
    <button onClick={onClick} title={label} aria-label={label} aria-pressed={active}
      className={cx("inline-flex size-7 items-center justify-center rounded-lg transition-colors hover:bg-white/[0.07] hover:text-fg", active ? "bg-white/[0.08] text-fg" : "text-dim")}>
      <Icon className="size-3.5" />
    </button>
  );
}

// ---- the command box -------------------------------------------------------------------------------------------------
const fixedPart = (usage: string) => usage.split(" <")[0];

function CommandBar({ bot, commands, isOwner, onRun, disabled }: {
  bot: Bot; commands: Command[]; isOwner: boolean; onRun: (text: string) => void; disabled: boolean;
}) {
  const key = `console-history:${bot.id}`;
  const [value, setValue] = useState("");
  const [history, setHistory] = useState<string[]>(() => {
    try { return JSON.parse(sessionStorage.getItem(key) || "[]"); } catch { return []; }
  });
  const [pos, setPos] = useState(-1); // -1: not browsing history
  const [pick, setPick] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  const typed = value.trim().toLowerCase();
  const suggestions = useMemo(() => {
    if (!typed) return [];
    return commands
      .filter((c) => c.usage.toLowerCase().startsWith(typed) || fixedPart(c.usage).toLowerCase().startsWith(typed))
      .filter((c) => c.usage.toLowerCase() !== typed)
      .slice(0, 6);
  }, [typed, commands]);

  function submit(text = value) {
    const t = text.trim();
    if (!t) return;
    const next = [t, ...history.filter((h) => h !== t)].slice(0, 50);
    setHistory(next);
    sessionStorage.setItem(key, JSON.stringify(next));
    setValue("");
    setPos(-1);
    onRun(t);
  }

  function choose(c: Command) {
    const fill = fixedPart(c.usage);
    setValue(c.usage.includes("<") ? `${fill} ` : fill);
    setPick(0);
    input.current?.focus();
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "Tab" && suggestions.length) {
      e.preventDefault();
      choose(suggestions[Math.min(pick, suggestions.length - 1)]);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (suggestions.length && pos === -1 && value) { setPick((p) => (p - 1 + suggestions.length) % suggestions.length); return; }
      const n = Math.min(history.length - 1, pos + 1);
      if (n >= 0) { setPos(n); setValue(history[n]); }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (suggestions.length && pos === -1 && value) { setPick((p) => (p + 1) % suggestions.length); return; }
      const n = pos - 1;
      setPos(Math.max(-1, n));
      setValue(n >= 0 ? history[n] : "");
    } else if (e.key === "Escape") {
      setValue("");
      setPos(-1);
    } else if (e.key === "l" && e.ctrlKey) {
      e.preventDefault();
      onRun("clear");
    }
  }

  return (
    <div className="relative border-t border-line bg-white/[0.02] transition-[background-color,box-shadow] focus-within:bg-white/[0.04] focus-within:shadow-[inset_0_0_0_1px_rgba(59,130,246,0.5)]">
      {suggestions.length > 0 && (
        <ul className="fade-in absolute inset-x-2 bottom-full mb-1 overflow-hidden rounded-xl border border-line-2 bg-panel-2 py-1 shadow-xl">
          {suggestions.map((c, i) => (
            <li key={c.usage}>
              <button onMouseDown={(e) => { e.preventDefault(); choose(c); }}
                className={cx("flex w-full items-baseline gap-3 px-3 py-1.5 text-left transition-colors", i === pick ? "bg-white/[0.07]" : "hover:bg-white/[0.04]")}>
                <span className="font-mono text-xs text-fg">{c.usage}</span>
                <span className="truncate text-xs text-dim">{c.description}</span>
                {c.level === "owner" && <span className="ml-auto shrink-0 text-[11px] text-faint">{isOwner ? "owner" : "owners only"}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="flex shrink-0 items-center font-mono text-xs text-accent-2">{bot.id}<ChevronRight className="size-3.5" /></span>
        <input ref={input} value={value} disabled={disabled} spellCheck={false} autoComplete="off"
          onChange={(e) => { setValue(e.target.value); setPos(-1); setPick(0); }} onKeyDown={onKey}
          placeholder={disabled ? "Disconnected" : bot.language === "python" ? "Type a command: restart, pip install -r requirements.txt, git status… (help lists them all)"
            : bot.language === "node" ? "Type a command: restart, npm install, git status… (help lists them all)" : "Type a command: restart, status, git status… (help lists them all)"}
          className="h-8 min-w-0 flex-1 bg-transparent font-mono text-[13px] outline-none placeholder:text-faint" />
        <span className="hidden shrink-0 text-[11px] text-faint md:block">↑↓ history · Tab complete</span>
      </div>
    </div>
  );
}
