import { useCallback, useEffect, useRef, useState } from "react";
import { Expand, Info, Maximize2, Monitor, MonitorOff, MousePointer2, Square, Users } from "lucide-react";
import { BASE, post, useApi } from "../lib/api";
import { ago, dateTime, duration, plural } from "../lib/format";
import { useCan } from "../lib/session";
import { Badge, Button, Empty, ErrorBox, Loading, Modal, Notice, PageHeader, Spinner, cx } from "../components/ui";

interface ScreenSession {
  id: number;
  user: string;
  sessionName: string | null;
  state: string;
  idleMinutes: number | null;
  logonAt: number | null;
  shotAt: number | null;
  agent: "running" | "starting" | "failed";
  agentError: string | null;
}
interface ScreensData { sessions: ScreenSession[]; error: string | null; time: number }

/** A picture older than this is from before the session was disconnected or locked */
const STALE_MS = 10_000;

function StateBadge({ s }: { s: ScreenSession }) {
  if (s.state === "active") return <Badge tone="ok" dot>Online</Badge>;
  if (s.state === "disconnected") return <Badge tone="warn" dot>Disconnected</Badge>;
  return <Badge dot>{s.state}</Badge>;
}

const idle = (m: number | null) => (m == null ? "—" : m < 1 ? "Active now" : `Idle ${duration(m * 60_000)}`);

/** The session's screen as a live MJPEG stream; reconnects if it drops (panel restart, network blip). */
function LiveImage({ s, stale }: { s: ScreenSession; stale: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    if (!broken) return;
    const t = setTimeout(() => { setBroken(false); setAttempt((n) => n + 1); }, 2000);
    return () => clearTimeout(t);
  }, [broken]);
  if (broken) return null;
  return (
    <img key={attempt} src={`${BASE}api/screens/${s.id}/live?a=${attempt}`} alt={`${s.user}'s screen`} onError={() => setBroken(true)}
      className={cx("absolute inset-0 size-full object-contain transition-[filter,opacity]", stale && "opacity-40 grayscale")} />
  );
}

// ---- remote control ----------------------------------------------------------------------------------------------------
type InputEvent =
  | { t: "m"; x: number; y: number }
  | { t: "d" | "u"; b: number }
  | { t: "w"; d: number }
  | { t: "kd" | "ku"; k: number }
  | { t: "c"; c: number };

/** Browser key codes to Windows virtual keys */
const VK: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, ShiftLeft: 160, ShiftRight: 161, ControlLeft: 162, ControlRight: 163,
  AltLeft: 164, AltRight: 165, Pause: 19, CapsLock: 20, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, PrintScreen: 44, Insert: 45, Delete: 46,
  MetaLeft: 91, MetaRight: 92, ContextMenu: 93, NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109,
  NumpadDecimal: 110, NumpadDivide: 111, NumLock: 144, ScrollLock: 145, Semicolon: 186, Equal: 187, Comma: 188,
  Minus: 189, Period: 190, Slash: 191, Backquote: 192, BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
};
for (let i = 0; i < 26; i++) VK[`Key${String.fromCharCode(65 + i)}`] = 65 + i;
for (let i = 0; i < 10; i++) { VK[`Digit${i}`] = 48 + i; VK[`Numpad${i}`] = 96 + i; }
for (let i = 1; i <= 24; i++) VK[`F${i}`] = 111 + i;

/** Sends input events to a session in order: one request at a time, mouse moves merged while one is on its way. */
function useRemoteInput(id: number) {
  const queue = useRef<InputEvent[]>([]);
  const busy = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const flush = useCallback(async () => {
    if (busy.current || !queue.current.length) return;
    busy.current = true;
    const events = queue.current.splice(0, 300);
    try {
      await post(`/screens/${id}/input`, { events });
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busy.current = false;
      if (queue.current.length) flush();
    }
  }, [id]);
  const send = useCallback((e: InputEvent) => {
    const q = queue.current;
    if (e.t === "m" && q.length && q[q.length - 1].t === "m") q[q.length - 1] = e;
    else q.push(e);
    flush();
  }, [flush]);
  return { send, error };
}

function Screen({ s, time, big, control, onInput }: { s: ScreenSession; time: number; big?: boolean; control?: boolean; onInput?: (e: InputEvent) => void }) {
  const stale = !s.shotAt || time - s.shotAt > STALE_MS;
  const box = useRef<HTMLDivElement>(null);
  const keys = useRef(new Set<number>());
  const typed = useRef(new Set<string>());
  const buttons = useRef(new Set<number>());
  const send = onInput || (() => {});

  // Let go of everything still held, so no key or button stays stuck down on the VPS
  const release = useCallback(() => {
    for (const k of keys.current) send({ t: "ku", k });
    for (const b of buttons.current) send({ t: "u", b });
    keys.current.clear();
    buttons.current.clear();
    typed.current.clear();
  }, [send]);

  useEffect(() => {
    if (!control) return;
    const el = box.current!;
    el.focus({ preventScroll: true });
    // The wheel has to be a non-passive listener to stop the page scrolling instead
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const px = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * 800 : e.deltaY;
      const d = Math.max(-1200, Math.min(1200, Math.round((-px / 100) * 120)));
      if (d) send({ t: "w", d });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => { el.removeEventListener("wheel", onWheel); release(); };
  }, [control, send, release]);

  /** The pointer's spot on the remote screen, 0..1 each way (the picture is letterboxed inside the box) */
  const spot = (e: React.MouseEvent) => {
    const img = box.current?.querySelector("img");
    if (!img || !img.naturalWidth) return null;
    const r = img.getBoundingClientRect();
    const scale = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
    const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
    const x = (e.clientX - r.left - (r.width - w) / 2) / w;
    const y = (e.clientY - r.top - (r.height - h) / 2) / h;
    return x < 0 || x > 1 || y < 0 || y > 1 ? null : { t: "m" as const, x, y };
  };
  const button = (e: React.MouseEvent) => (e.button === 2 ? 2 : e.button === 1 ? 1 : 0);

  const handlers = control ? {
    tabIndex: 0,
    onMouseMove: (e: React.MouseEvent) => { const p = spot(e); if (p) send(p); },
    onMouseDown: (e: React.MouseEvent) => {
      e.preventDefault();
      box.current?.focus({ preventScroll: true });
      const p = spot(e);
      if (!p) return;
      send(p);
      buttons.current.add(button(e));
      send({ t: "d", b: button(e) });
    },
    onMouseUp: (e: React.MouseEvent) => {
      if (!buttons.current.delete(button(e))) return;
      send({ t: "u", b: button(e) });
    },
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
    onKeyDown: (e: React.KeyboardEvent) => {
      // Handled here, so the dialog doesn't close on Escape and Tab doesn't move focus
      e.preventDefault();
      if ([...e.key].length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        typed.current.add(e.code);
        send({ t: "c", c: e.key.codePointAt(0)! });
        return;
      }
      const k = VK[e.code];
      if (!k) return;
      keys.current.add(k);
      send({ t: "kd", k });
    },
    onKeyUp: (e: React.KeyboardEvent) => {
      e.preventDefault();
      if (typed.current.delete(e.code)) return;
      const k = VK[e.code];
      if (!k || !keys.current.delete(k)) return;
      send({ t: "ku", k });
    },
    onBlur: release,
  } : {};

  return (
    <div ref={box} data-screen {...handlers}
      className={cx("relative grid aspect-video place-items-center overflow-hidden bg-black/50 outline-none [&:fullscreen]:aspect-auto [&:fullscreen]:bg-black",
        big && "rounded-lg border border-line [&:fullscreen]:rounded-none [&:fullscreen]:border-0",
        control && "cursor-default ring-2 ring-accent focus:ring-accent")}>
      {s.shotAt ? <LiveImage s={s} stale={stale} /> : null}
      {!stale && <span className="absolute left-2 top-2 flex items-center gap-1.5 rounded-md bg-black/60 px-2 py-0.5 text-[11px] font-semibold tracking-wide text-white"><span className="size-1.5 rounded-full bg-[#ef4444] dot-on" />LIVE</span>}
      {stale && (
        <div className="relative flex flex-col items-center gap-2 px-4 text-center text-sm text-dim">
          {s.state === "disconnected" ? <><MonitorOff className="size-6" />Disconnected: nothing on screen{s.shotAt ? <span className="text-xs text-faint">Last picture {ago(s.shotAt)}</span> : null}</>
            : s.agent === "failed" ? <><MonitorOff className="size-6 text-[#f87171]" />Couldn't start screen capture{s.agentError && <span className="max-w-sm truncate text-xs text-faint" title={s.agentError}>{s.agentError}</span>}</>
            : s.shotAt ? <><MonitorOff className="size-6" />Not updating: screen locked, or their Remote Desktop window is minimized<span className="text-xs text-faint">Last picture {ago(s.shotAt)}</span></>
            : <><Spinner className="size-5" />Starting screen capture…</>}
        </div>
      )}
    </div>
  );
}

export function ScreensPage() {
  const isOwner = useCan("owner");
  const { data, error, loading } = useApi<ScreensData>(isOwner ? "/screens" : null, { interval: 2000 });
  const [open, setOpen] = useState<number | null>(null);
  if (!isOwner) return <Empty icon={Monitor} title="Owners only">Only owners can see who's logged in to the VPS and their screens.</Empty>;

  const sessions = data?.sessions || [];
  const online = sessions.filter((s) => s.state === "active").length;
  const selected = sessions.find((s) => s.id === open) || null;
  return (
    <>
      <PageHeader title="Screens" subtitle={data
        ? `${plural(sessions.length, "account")} logged in to the VPS, ${online} online right now. Screens are live.`
        : "Who's logged in to the VPS, and what's on their screen."} />
      {data?.error && <ErrorBox error={data.error} className="mb-6" />}
      {error ? <ErrorBox error={error} /> : loading && !data ? <Loading /> : !sessions.length ? (
        <Empty icon={Users} title="Nobody's logged in">No one is connected to the VPS with Remote Desktop.</Empty>
      ) : (
        <>
          <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
            {sessions.map((s) => (
              <button key={s.id} type="button" onClick={() => setOpen(s.id)}
                className="card group overflow-hidden text-left transition-colors hover:border-line-2">
                <div className="relative">
                  <Screen s={s} time={data!.time} />
                  <span className="absolute right-2 top-2 rounded-md bg-black/60 p-1.5 text-white opacity-0 transition-opacity group-hover:opacity-100"><Maximize2 className="size-4" /></span>
                </div>
                <div className="flex items-center gap-3 border-t border-line px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-semibold">{s.user}</div>
                    <div className="truncate text-xs text-dim" title={s.logonAt ? `Logged in ${dateTime(s.logonAt)}` : undefined}>
                      {s.state === "active" ? idle(s.idleMinutes) : `Away ${s.idleMinutes != null ? duration(s.idleMinutes * 60_000) : ""}`} · logged in {ago(s.logonAt)}
                    </div>
                  </div>
                  <StateBadge s={s} />
                </div>
              </button>
            ))}
          </div>
          <Notice icon={Info} className="mt-6">
            Screens are only captured while this page is open. Open a screen to take control of it with your mouse and keyboard. People see a VPS Manager icon in their taskbar's tray while their screen is being viewed or controlled.
          </Notice>
        </>
      )}
      <Modal open={!!selected} onClose={() => setOpen(null)} size="xl"
        title={selected && <span className="flex items-center gap-3">{selected.user}<StateBadge s={selected} /></span>}>
        {selected && data && <ScreenDetail key={selected.id} s={selected} time={data.time} />}
      </Modal>
    </>
  );
}

/** The big view of one session: live screen, Take control, full screen, details. */
function ScreenDetail({ s, time }: { s: ScreenSession; time: number }) {
  const [control, setControl] = useState(false);
  const { send, error } = useRemoteInput(s.id);
  const wrap = useRef<HTMLDivElement>(null);
  const live = !!s.shotAt && time - s.shotAt <= STALE_MS;
  const keyboard = (navigator as any).keyboard as { lock?: () => Promise<void>; unlock?: () => void } | undefined;
  useEffect(() => { if (!live) setControl(false); }, [live]);
  useEffect(() => { if (!control) keyboard?.unlock?.(); }, [control, keyboard]);

  const fullScreen = async () => {
    const el = wrap.current?.querySelector<HTMLElement>("[data-screen]");
    if (!el) return;
    await el.requestFullscreen().catch(() => {});
    // In full screen Chrome can pass Escape, Alt+Tab and the Windows key through too (hold Escape to leave)
    if (control) keyboard?.lock?.().catch(() => {});
  };

  return (
    <div ref={wrap}>
      <Screen s={s} time={time} big control={control} onInput={send} />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {control
          ? <Button variant="danger" icon={Square} onClick={() => setControl(false)}>Stop control</Button>
          : <Button variant="primary" icon={MousePointer2} disabled={!live} onClick={() => setControl(true)}
              title={live ? "Use your mouse and keyboard on this screen" : "The screen has to be live to control it"}>Take control</Button>}
        <Button icon={Expand} onClick={fullScreen}>Full screen</Button>
        <span className="ml-auto text-xs text-faint">
          {control ? "Your mouse and keyboard go to the VPS while the screen has focus. Click it if typing stops." : live ? "Watching only." : ""}
        </span>
      </div>
      {error && <ErrorBox error={error} className="mt-3" />}
      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
        {[
          ["Logged in", dateTime(s.logonAt)],
          ["Idle", s.idleMinutes == null ? "—" : s.idleMinutes < 1 ? "Active now" : duration(s.idleMinutes * 60_000)],
          ["Session", `${s.id}${s.sessionName ? ` · ${s.sessionName}` : ""}`],
          ["Last frame", s.shotAt ? ago(s.shotAt) : "—"],
        ].map(([k, v]) => (
          <div key={k}><dt className="text-xs text-faint">{k}</dt><dd className="mt-0.5 font-medium">{v}</dd></div>
        ))}
      </dl>
    </div>
  );
}
