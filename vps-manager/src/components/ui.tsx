import { Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ChangeEvent, type CSSProperties, type InputHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, ChevronDown, Copy, Loader2, RefreshCw, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";

export function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(" ");
}

/** VPS Manager's mark: three server units on a blue tile with a V cut through them (the cut reads as V, what is left as
 *  M) and one status light. The same drawing as public/favicon.svg. */
export function LogoMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} className={cx("shrink-0", className)} aria-hidden="true">
      <rect width="64" height="64" rx="15" fill="#2563eb" />
      <g fill="#fff">
        <rect x="13" y="13" width="38" height="10" rx="2.5" />
        <rect x="13" y="27" width="38" height="10" rx="2.5" />
        <rect x="13" y="41" width="38" height="10" rx="2.5" />
      </g>
      <path d="M22 11h20L32 46.5z" fill="#2563eb" />
      <circle cx="45" cy="46" r="2.25" fill="#2563eb" />
    </svg>
  );
}

// ---- Buttons -----------------------------------------------------------------------------------------------------------
type Variant = "primary" | "secondary" | "ghost" | "danger" | "success";
const VARIANTS: Record<Variant, string> = {
  primary: "btn-primary",
  secondary: "border border-line-2 bg-white/[0.03] text-fg hover:border-white/25 hover:bg-white/[0.07]",
  ghost: "text-dim hover:bg-white/[0.06] hover:text-fg",
  danger: "border border-bad/35 text-[#f87171] hover:border-bad/60 hover:bg-bad/10",
  success: "border border-ok/35 text-[#4ade80] hover:border-ok/60 hover:bg-ok/10",
};

export function Button({ variant = "secondary", size = "md", icon: Icon, loading, className, children, disabled, ...rest }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md"; icon?: LucideIcon; loading?: boolean }) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium select-none",
        "transition-[background-color,border-color,color,scale] duration-150 active:scale-[0.98]",
        "disabled:pointer-events-none disabled:opacity-45",
        size === "sm" ? "h-8 px-3 text-[13px]" : "h-9 px-4 text-[13.5px]",
        VARIANTS[variant],
        className,
      )}
    >
      {loading ? <Loader2 className={cx("animate-spin", size === "sm" ? "size-3.5" : "size-4")} /> : Icon && <Icon className={size === "sm" ? "size-3.5" : "size-4"} />}
      {children}
    </button>
  );
}

export function IconButton({ icon: Icon, label, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: LucideIcon; label: string }) {
  return (
    <button {...rest} title={label} aria-label={label}
      className={cx("inline-flex size-8 items-center justify-center rounded-lg text-dim transition-colors hover:bg-white/[0.07] hover:text-fg disabled:opacity-40", className)}>
      <Icon className="size-4" />
    </button>
  );
}

// ---- Surfaces ----------------------------------------------------------------------------------------------------------
export function Card({ title, subtitle, actions, children, className, padded = true, icon: Icon }:
  { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; padded?: boolean; icon?: LucideIcon }) {
  return (
    <section className={cx("card", className)}>
      {(title || actions) && (
        <header className="flex items-center gap-3 border-b border-line px-5 py-3.5">
          {Icon && <Icon className="size-4 text-faint" />}
          <div className="min-w-0 flex-1">
            {title && <h2 className="text-[14px] font-semibold">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-[12.5px] text-dim">{subtitle}</p>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={padded ? "p-5" : ""}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions, icon }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-center gap-4">
      {icon}
      <div className="min-w-0 flex-1">
        <h1 className="text-[26px] font-semibold leading-tight tracking-tight sm:text-[28px]">{title}</h1>
        {subtitle && <div className="mt-1 text-[14px] text-dim">{subtitle}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

// ---- Status ----------------------------------------------------------------------------------------------------------
export type Tone = "ok" | "warn" | "bad" | "info" | "accent" | "neutral";
const TONES: Record<Tone, string> = {
  ok: "border-ok/25 bg-ok/10 text-[#4ade80]",
  warn: "border-warn/25 bg-warn/10 text-[#fbbf24]",
  bad: "border-bad/25 bg-bad/10 text-[#f87171]",
  info: "border-accent/25 bg-accent/10 text-accent-2",
  accent: "border-accent/35 bg-accent/15 text-[#93c5fd]",
  neutral: "border-line bg-white/[0.04] text-dim",
};

export function Badge({ tone = "neutral", children, className, dot }: { tone?: Tone; children: ReactNode; className?: string; dot?: boolean }) {
  return (
    <span className={cx("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-px text-[12px] font-medium leading-5", TONES[tone], className)}>
      {dot && <span className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

const STATE: Record<string, { tone: Tone; label: string }> = {
  running: { tone: "ok", label: "Running" },
  partial: { tone: "warn", label: "Partly running" },
  stopped: { tone: "bad", label: "Stopped" },
  unknown: { tone: "neutral", label: "Unknown" },
};
export function StateBadge({ state }: { state: string }) {
  const s = STATE[state] || STATE.unknown;
  return <Badge tone={s.tone} dot>{s.label}</Badge>;
}

/** A status light. pulse adds a soft "live" ping around it. */
export function StatusDot({ state, className, pulse }: { state: string; className?: string; pulse?: boolean }) {
  const color = state === "running" ? "bg-ok" : state === "partial" ? "bg-warn" : state === "stopped" ? "bg-bad" : "bg-faint";
  return <span className={cx("inline-block size-2 shrink-0 rounded-full", color, pulse && state !== "unknown" && "dot-on", className)} />;
}

const JOB_TONE: Record<string, Tone> = { running: "info", queued: "info", success: "ok", failed: "bad" };
export function JobBadge({ status }: { status: string }) {
  return <Badge tone={JOB_TONE[status] || "neutral"}>{status === "running" ? <><Loader2 className="size-3 animate-spin" />running</> : status}</Badge>;
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cx("size-5 animate-spin text-dim", className)} />;
}

export function Loading({ label = "Loading" }: { label?: string }) {
  return <div className="fade-in flex items-center justify-center gap-2.5 py-16 text-sm text-dim"><Spinner className="size-4" />{label}…</div>;
}

export function Empty({ icon: Icon, title, children, action }: { icon?: LucideIcon; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
      {Icon && <div className="mb-3 rounded-xl border border-line bg-white/[0.03] p-3"><Icon className="size-5 text-dim" /></div>}
      <p className="text-[15px] font-semibold">{title}</p>
      {children && <div className="mt-1.5 max-w-md text-sm text-dim">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorBox({ error, onRetry, className }: { error: { message: string } | string; onRetry?: () => void; className?: string }) {
  return (
    <div className={cx("flex items-start gap-3 rounded-xl border border-bad/30 bg-bad/[0.06] p-4 text-sm", className)}>
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#f87171]" />
      <div className="min-w-0 flex-1 text-fg/90">{typeof error === "string" ? error : error.message}</div>
      {onRetry && <Button size="sm" variant="ghost" icon={RefreshCw} onClick={onRetry}>Retry</Button>}
    </div>
  );
}

export function Notice({ tone = "info", children, icon: Icon, className }: { tone?: Tone; children: ReactNode; icon?: LucideIcon; className?: string }) {
  return (
    <div className={cx("flex items-start gap-3 rounded-xl border p-3.5 text-sm", TONES[tone], className)}>
      {Icon && <Icon className="mt-0.5 size-4 shrink-0" />}
      <div className="min-w-0 flex-1 text-fg/90">{children}</div>
    </div>
  );
}

export function Stat({ label, value, sub, icon: Icon, tone }: { label: string; value: ReactNode; sub?: ReactNode; icon?: LucideIcon; tone?: Tone }) {
  return (
    <div className="card p-5">
      <div className="flex items-center gap-2 text-[13px] text-dim">
        {Icon && <Icon className="size-4 text-faint" />}
        {label}
      </div>
      <div className={cx("num mt-2 text-[26px] font-semibold leading-none tracking-tight",
        tone === "bad" ? "text-[#f87171]" : tone === "warn" ? "text-[#fbbf24]" : tone === "ok" ? "text-[#4ade80]" : "text-fg")}>{value}</div>
      {sub && <div className="mt-2 text-xs text-faint">{sub}</div>}
    </div>
  );
}

export function Meter({ value, className }: { value: number | null | undefined; className?: string }) {
  const v = Math.max(0, Math.min(100, value ?? 0));
  return (
    <div className={cx("meter", className)}>
      <div className={cx("meter-fill", v > 90 ? "bad" : v > 75 && "warn")} style={{ width: `${v}%` }} />
    </div>
  );
}

// ---- Forms -------------------------------------------------------------------------------------------------------------
const FIELD = "w-full rounded-lg border border-line-2 bg-white/[0.02] px-3 text-sm text-fg placeholder:text-faint transition-[border-color,box-shadow,background-color] duration-150 hover:border-white/20 focus:border-accent focus:bg-white/[0.03] focus:outline-none focus:ring-[3px] focus:ring-accent/25 disabled:opacity-60 [&>option]:bg-panel-2";

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...rest} className={cx(FIELD, "h-10", className)} />;
}
export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...rest} className={cx(FIELD, "py-2 min-h-20", className)} />;
}
type Opt = { value: string; label: string; disabled: boolean; group?: string };

/** Plain text of an option's children ("Pro" or {"Plan "}{n}) */
function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return "";
}

/** The <option>s inside a Select's children, through fragments, arrays and <optgroup>s */
function optionsOf(children: ReactNode, group?: string, disabled = false): Opt[] {
  const out: Opt[] = [];
  Children.forEach(children, (c) => {
    if (!isValidElement(c)) return;
    const el = c as ReactElement<{ value?: string | number; children?: ReactNode; disabled?: boolean; label?: string }>;
    if (el.type === Fragment) out.push(...optionsOf(el.props.children, group, disabled));
    else if (el.type === "optgroup") out.push(...optionsOf(el.props.children, el.props.label, disabled || !!el.props.disabled));
    else if (el.type === "option") {
      const label = textOf(el.props.children);
      out.push({ value: String(el.props.value ?? label), label, disabled: disabled || !!el.props.disabled, group });
    }
  });
  return out;
}

const SEARCH_AT = 9; // a search box once a list has this many options

/**
 * A dropdown drawn in the panel's own style (the browser's own list is square, with a system font and a blue
 * highlight). Same props as a <select>: value, onChange(e => e.target.value), <option> children. A hidden real
 * <select> stays underneath for forms and "required".
 */
export function Select({ className, children, value, onChange, disabled, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  const opts = optionsOf(children);
  const current = String(value ?? "");
  const chosen = opts.find((o) => o.value === current);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<CSSProperties>({});
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const searchable = opts.length >= SEARCH_AT;
  const shown = opts.filter((o) => !query || o.label.toLowerCase().includes(query.trim().toLowerCase()));
  const pickable = shown.filter((o) => !o.disabled);

  const place = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    const below = innerHeight - r.bottom - 8, above = r.top - 8;
    const up = below < 240 && above > below;
    setPos({ left: Math.max(8, Math.min(r.left, innerWidth - Math.max(r.width, 200) - 8)), minWidth: r.width,
             maxHeight: Math.max(140, Math.min(340, up ? above : below)),
             ...(up ? { bottom: innerHeight - r.top + 6 } : { top: r.bottom + 6 }) });
  };
  const show = () => {
    if (disabled) return;
    setQuery("");
    setActive(Math.max(0, opts.filter((o) => !o.disabled).findIndex((o) => o.value === current)));
    place();
    setOpen(true);
  };
  const close = (refocus = false) => { setOpen(false); if (refocus) btn.current?.focus(); };
  const pick = (o: Opt) => {
    close(true);
    if (o.value === current) return;
    const target = { value: o.value, name: rest.name } as HTMLSelectElement;
    onChange?.({ target, currentTarget: target } as unknown as ChangeEvent<HTMLSelectElement>);
  };

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) close();
    };
    const scroll = (e: Event) => { if (!menu.current?.contains(e.target as Node)) place(); };
    const resize = () => close();
    document.addEventListener("mousedown", down);
    addEventListener("scroll", scroll, true);
    addEventListener("resize", resize);
    (menu.current?.querySelector("input") ?? menu.current)?.focus();
    return () => { document.removeEventListener("mousedown", down); removeEventListener("scroll", scroll, true); removeEventListener("resize", resize); };
  }, [open]);
  useEffect(() => { // keep the highlighted option in view
    if (open) list.current?.querySelector<HTMLElement>("[data-active=true]")?.scrollIntoView({ block: "nearest" });
  }, [open, active, query]);

  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(a + 1, pickable.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); const o = pickable[active]; if (o) pick(o); }
    else if (e.key === "Escape") { e.preventDefault(); close(true); }
    else if (e.key === "Tab") close();
    else if (!searchable && e.key.length === 1) { // type to jump, like a normal dropdown
      const n = pickable.length;
      for (let i = 1; i <= n; i++) {
        if (pickable[(active + i) % n].label.toLowerCase().startsWith(e.key.toLowerCase())) { setActive((active + i) % n); break; }
      }
    }
  };

  let lastGroup: string | undefined;
  return (
    // The real <select> shares the button's grid cell, unseen: it keeps the width a <select> would have (its
    // longest option), so a compact dropdown doesn't change size with each pick
    <div className={cx("relative inline-grid align-middle", !/(^|\s)w-/.test(className ?? "") && "w-full", className)}>
      <select {...rest} value={value} onChange={onChange} disabled={disabled} tabIndex={-1} aria-hidden="true"
              className={cx(FIELD, "pointer-events-none invisible h-10 appearance-none pr-9 [grid-area:1/1]")}>{children}</select>
      <button ref={btn} type="button" disabled={disabled} aria-haspopup="listbox" aria-expanded={open}
              onClick={() => (open ? close() : show())}
              onKeyDown={(e) => { if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) { e.preventDefault(); show(); } }}
              className={cx(FIELD, "relative flex h-10 min-w-0 items-center gap-2 text-left [grid-area:1/1]", open && "border-accent bg-white/[0.03] ring-[3px] ring-accent/25")}>
        <span className={cx("min-w-0 flex-1 truncate", !chosen && "text-faint")}>{chosen?.label || " "}</span>
        <ChevronDown className={cx("size-4 shrink-0 text-faint transition-transform duration-150", open && "rotate-180")} />
      </button>
      {open && createPortal(
        <div ref={menu} role="listbox" tabIndex={-1} onKeyDown={onKey} style={pos}
             className="fixed z-[1000] flex max-w-[min(420px,calc(100vw-16px))] flex-col rounded-xl border border-line-2 bg-panel-2 p-1.5 shadow-2xl shadow-black/60 outline-none">
          {searchable && (
            <input value={query} onChange={(e) => { setQuery(e.target.value); setActive(0); }} placeholder="Search"
                   autoComplete="off" spellCheck={false} className={cx(FIELD, "mb-1.5 h-9 shrink-0")} />
          )}
          <div ref={list} className="min-h-0 overflow-y-auto">
            {shown.length === 0 && <div className="px-2.5 py-3 text-sm text-faint">No matches</div>}
            {shown.map((o) => {
              const head = o.group && o.group !== lastGroup ? o.group : null;
              lastGroup = o.group;
              const i = pickable.indexOf(o);
              const on = o.value === current;
              return (
                <Fragment key={o.value}>
                  {head && <div className="px-2.5 pb-1 pt-2.5 text-[11px] font-semibold uppercase tracking-wider text-faint">{head}</div>}
                  <div role="option" aria-selected={on} data-active={i === active && i >= 0}
                       onMouseMove={() => i >= 0 && i !== active && setActive(i)} onClick={() => !o.disabled && pick(o)}
                       className={cx("flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm",
                                     i === active && i >= 0 && "bg-white/[0.07]", on && "font-medium",
                                     o.disabled && "cursor-default opacity-40")}>
                    <span className="min-w-0 flex-1 truncate">{o.label || " "}</span>
                    <Check className={cx("size-4 shrink-0 text-accent-2", !on && "invisible")} />
                  </div>
                </Fragment>
              );
            })}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

export function Field({ label, hint, children, className }: { label: ReactNode; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={cx("block", className)}>
      <span className="mb-1.5 block text-[13px] font-medium text-dim">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-faint">{hint}</span>}
    </label>
  );
}

export function Toggle({ checked, onChange, label, description, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; description?: ReactNode; disabled?: boolean }) {
  return (
    <label className={cx("flex items-start gap-3", disabled ? "opacity-50" : "cursor-pointer")}>
      <button type="button" role="switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}
        className={cx("relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors duration-200",
          checked ? "border-accent bg-accent" : "border-line-2 bg-white/10")}>
        <span className={cx("inline-block size-3.5 rounded-full bg-white shadow transition-transform duration-200 ease-out", checked ? "translate-x-[17px]" : "translate-x-[2px]")} />
      </button>
      {(label || description) && (
        <span className="min-w-0">
          {label && <span className="block text-sm font-medium">{label}</span>}
          {description && <span className="mt-0.5 block text-xs text-dim">{description}</span>}
        </span>
      )}
    </label>
  );
}

// ---- Tabs --------------------------------------------------------------------------------------------------------------
/** Underlined tabs. The blue underline glides to the tab you pick; on narrow screens the row scrolls to keep it in view.
 *  className goes on the outer row, which draws the grey line under the tabs (border-b-0 removes it). */
export function Tabs<T extends string>({ tabs, value, onChange, className }: { tabs: { id: T; label: ReactNode; count?: number | null; icon?: LucideIcon }[]; value: T; onChange: (v: T) => void; className?: string }) {
  const strip = useRef<HTMLDivElement>(null);
  const [bar, setBar] = useState<{ x: number; w: number } | null>(null);
  useLayoutEffect(() => {
    const box = strip.current;
    const el = box?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(value)}"]`);
    if (!box || !el) {
      setBar(null);
      return;
    }
    const place = () => setBar((b) => (b && b.x === el.offsetLeft && b.w === el.offsetWidth ? b : { x: el.offsetLeft, w: el.offsetWidth }));
    place();
    const left = el.offsetLeft;
    const right = left + el.offsetWidth;
    const behavior = matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    if (left < box.scrollLeft) box.scrollTo({ left: left - 16, behavior });
    else if (right > box.scrollLeft + box.clientWidth) box.scrollTo({ left: right - box.clientWidth + 16, behavior });
    // Every tab, not only the active one: a count badge changing on a tab to its left moves it too
    const ro = new ResizeObserver(place);
    ro.observe(box);
    box.querySelectorAll<HTMLElement>("[data-tab]").forEach((t) => ro.observe(t));
    return () => ro.disconnect();
  }, [value, tabs.length]);
  return (
    <div className={cx("border-b border-line", className)}>
      <div ref={strip} role="tablist" className="relative -mb-px flex gap-1 overflow-x-auto [scrollbar-width:none]">
        {tabs.map((t) => {
          const on = value === t.id;
          return (
            <button key={t.id} type="button" role="tab" aria-selected={on} data-tab={t.id} onClick={() => onChange(t.id)} onFocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })} className={cx("tab focus-visible:outline-offset-[-2px]", on && "active")}>
              {t.icon && <t.icon className="size-4" />}
              {t.label}
              {t.count != null && <span className={cx("num rounded-full px-1.5 text-[11px] leading-[18px]", on ? "bg-accent/20 text-[#bfdbfe]" : "bg-white/[0.07] text-dim")}>{t.count}</span>}
            </button>
          );
        })}
        {bar && <span className="tab-bar" style={{ width: bar.w, transform: `translateX(${bar.x}px)` }} />}
      </div>
    </div>
  );
}

/** Wrap what a tab shows in this: when the tab changes, the new content slides in from the side of the tab you picked
 *  (from the right for a tab further right, from the left for one further left). order = the tab ids, left to right. */
export function TabPanel({ value, order, children, className }: { value: string; order: readonly string[]; children: ReactNode; className?: string }) {
  const [shown, setShown] = useState(value);
  const [dir, setDir] = useState(0);
  if (shown !== value) {
    setShown(value);
    setDir(order.indexOf(value) < order.indexOf(shown) ? -1 : 1);
  }
  return <div key={value} className={cx("tab-in", className)} style={{ "--dir": dir } as CSSProperties}>{children}</div>;
}

// ---- Modal -------------------------------------------------------------------------------------------------------------
export function Modal({ open, onClose, title, children, footer, size = "md" }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; size?: "sm" | "md" | "lg" | "xl" }) {
  useEffect(() => {
    if (!open) return;
    // An Escape something inside already used (a dropdown closing its list) leaves the dialog open
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  // Keyboard focus moves into the dialog when it opens (unless a field in it took it already) and goes back to the
  // button that opened it when it closes
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useEffect(() => {
    if (!open) return;
    const from = document.activeElement as HTMLElement | null;
    const el = box.current;
    if (el && !el.contains(document.activeElement)) {
      const field = el.querySelector<HTMLElement>("input:not([type=hidden]):not([disabled]), textarea:not([disabled])");
      (field ?? el).focus({ preventScroll: true });
    }
    return () => { if (from && from.isConnected) from.focus({ preventScroll: true }); };
  }, [open]);
  if (!open) return null;
  const width = { sm: "max-w-md", md: "max-w-lg", lg: "max-w-2xl", xl: "max-w-4xl" }[size];
  return (
    <div className="overlay-in fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 pt-[10vh] backdrop-blur-[3px]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className={cx("dialog-in w-full rounded-xl outline-noneborder border-line-2 bg-panel shadow-[0_30px_80px_-20px_rgba(0,0,0,0.9)]", width)}>
        <div className="flex items-center gap-3 border-b border-line px-5 py-4">
          <h3 id={titleId} className="flex-1 text-[15px] font-semibold">{title}</h3>
          <IconButton icon={X} label="Close" onClick={onClose} />
        </div>
        <div className="px-5 py-4">{children}</div>
        {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3.5">{footer}</div>}
      </div>
    </div>
  );
}

// ---- Misc --------------------------------------------------------------------------------------------------------------
export function CopyButton({ text, label = "Copy", size = "sm" }: { text: string; label?: string; size?: "sm" | "md" }) {
  const [done, setDone] = useState(false);
  return (
    <Button size={size} variant="ghost" icon={done ? Check : Copy} onClick={async (e) => {
      e.preventDefault();
      await navigator.clipboard.writeText(text);
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    }}>{done ? "Copied" : label}</Button>
  );
}

export function Code({ children, className }: { children: ReactNode; className?: string }) {
  return <code className={cx("rounded-md border border-line bg-white/[0.04] px-1.5 py-0.5 font-mono text-[12px] text-[#bfdbfe]", className)}>{children}</code>;
}

export function Avatar({ id, avatar, name, size = 28 }: { id?: string; avatar?: string | null; name?: string; size?: number }) {
  // Novel's login saved the full picture address; the panel's own login saves Discord's avatar hash
  const src = avatar && /^https:\/\//.test(avatar) ? avatar : id && avatar ? `https://cdn.discordapp.com/avatars/${id}/${avatar}.png?size=64` : null;
  return src ? (
    <img src={src} alt="" width={size} height={size} className="shrink-0 rounded-full bg-white/10 ring-1 ring-white/10" style={{ width: size, height: size }} />
  ) : (
    <span className="inline-flex shrink-0 items-center justify-center rounded-full bg-accent/20 text-xs font-semibold text-[#dbeafe] ring-1 ring-accent/30" style={{ width: size, height: size }}>
      {(name || "?").slice(0, 1).toUpperCase()}
    </span>
  );
}

// Table styling shared by every list
export const table = {
  wrap: "overflow-x-auto",
  table: "w-full text-sm",
  th: "border-b border-line px-5 py-2.5 text-left text-[12.5px] font-medium text-faint whitespace-nowrap",
  td: "border-b border-line px-5 py-3 align-middle",
  tr: "transition-colors hover:bg-white/[0.025]",
};
