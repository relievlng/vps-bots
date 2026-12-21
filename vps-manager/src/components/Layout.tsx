import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router";
import { Activity, CreditCard, LayoutDashboard, LogOut, Menu, Monitor, Rocket, Settings, Users, WifiOff, X } from "lucide-react";
import { BASE } from "../lib/api";
import { useCan, useMe, useOverview, type Bot } from "../lib/session";
import { Avatar, LogoMark, StatusDot, cx } from "./ui";

/** A bot's letter tile. */
export function BotGlyph({ bot, size = "md" }: { bot: Pick<Bot, "name" | "language" | "kind">; size?: "sm" | "md" | "lg" }) {
  const cls = size === "lg" ? "size-12 text-[18px] rounded-xl" : size === "sm" ? "size-6 text-[11px] rounded-md" : "size-10 text-[15px] rounded-lg";
  return <span className={cx("glyph", cls)}>{bot.name.slice(0, 1).toUpperCase()}</span>;
}

/** The top bar: the site's name, how many bots are up, and who's logged in. */
function TopBar({ onMenu }: { onMenu: () => void }) {
  const me = useMe();
  const { data } = useOverview();
  const bots = data?.bots || [];
  const up = bots.filter((b) => b.state === "running").length;
  const allUp = !!data && data.agent.ok && !data.stale && up === bots.length;
  const logout = async () => {
    const r = await fetch(`${BASE}auth/logout`, { method: "POST" }).then((x) => x.json()).catch(() => ({}));
    location.href = r.next || `${BASE}login`;
  };
  return (
    <header className="topbar">
      {/* .icon-btn sets its own display outside Tailwind's layers, so hiding it on wide screens needs the "!" */}
      <button type="button" onClick={onMenu} className="icon-btn lg:!hidden" aria-label="Open menu"><Menu className="size-5" /></button>
      <Link to="/" className="brand" aria-label="VPS Manager: Overview">
        <LogoMark size={28} />
        <span className="brand-name"><b>VPS</b> Manager</span>
      </Link>
      <span className="crumb-sep hide-sm" aria-hidden="true">/</span>
      <span className="crumb hide-sm">winksleftnut.men</span>
      <div className="ml-auto flex items-center gap-3">
        {data && (
          <Link to="/" className={cx("sys-chip hide-xs", allUp ? "ok" : "bad")} title="Bots running on the VPS">
            <span className={cx("dot", allUp && "dot-on")} />
            <span className="num">{!data.agent.ok ? "VPS offline" : `${up} of ${bots.length} online`}</span>
          </Link>
        )}
        <div className="user-chip">
          <Avatar id={me.user.id} avatar={me.user.avatar} name={me.user.username} size={28} />
          <span className="who hide-sm"><b>{me.user.username}</b><small>{me.user.role}</small></span>
          <button type="button" className="icon-btn" onClick={logout} title="Log out" aria-label="Log out"><LogOut className="size-4" /></button>
        </div>
      </div>
    </header>
  );
}

function SideLink({ to, icon: Icon, children, end }: { to: string; icon: typeof Activity; children: ReactNode; end?: boolean }) {
  return (
    <NavLink to={to} end={end} className={({ isActive }) => cx("side-link", isActive && "active")}>
      <Icon className="size-4" />
      <span className="truncate">{children}</span>
    </NavLink>
  );
}

/** The menu: the panel's pages, then every bot with its status light. */
function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const { data } = useOverview();
  const isOwner = useCan("owner");
  const bots = data?.bots || [];
  const host = data?.system?.hostname;
  return (
    <div onClick={(e) => (e.target as HTMLElement).closest("a") && onNavigate?.()}>
      <div className="side-label">Manage</div>
      <SideLink to="/" icon={LayoutDashboard} end>Overview</SideLink>
      <SideLink to="/subscriptions" icon={CreditCard}>Subscriptions</SideLink>
      <SideLink to="/activity" icon={Activity}>Activity</SideLink>
      <SideLink to="/team" icon={Users}>Team</SideLink>
      {isOwner && <SideLink to="/screens" icon={Monitor}>Screens</SideLink>}
      {isOwner && <SideLink to="/deploy" icon={Rocket}>Deploy</SideLink>}
      {isOwner && <SideLink to="/settings" icon={Settings}>Settings</SideLink>}
      <div className="side-label">
        <span>Bots</span>
        {data && !data.agent.ok && <WifiOff className="size-3.5 text-bad" />}
      </div>
      {bots.map((b) => (
        <NavLink key={b.id} to={`/bots/${b.id}`} className={({ isActive }) => cx("side-link", isActive && "active")}>
          <StatusDot state={data?.stale ? "unknown" : b.state} className="mx-1" />
          <span className="min-w-0 flex-1 truncate">{b.name}</span>
          {b.billing?.suspendedAt ? <span className="rounded-full bg-bad/15 px-1.5 text-[11px] font-medium text-[#f87171]">Unpaid</span> : null}
        </NavLink>
      ))}
      {host && <div className="mt-8 truncate px-2.5 text-xs text-faint">{host}</div>}
    </div>
  );
}

export function Layout() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  // Escape closes the menu drawer
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <>
      <TopBar onMenu={() => setOpen(true)} />
      <div className="dash">
        <aside className="side hidden lg:block"><Sidebar /></aside>
        {open && (
          <div className="fixed inset-0 z-50 lg:hidden">
            <div className="overlay-in absolute inset-0 bg-black/60 backdrop-blur-[2px]" onClick={() => setOpen(false)} />
            {/* .side sets its own top, height, background and padding outside Tailwind's layers, hence the "!".
                The top padding keeps the close button clear of the first label. */}
            <aside className="side drawer-in absolute inset-y-0 left-0 !top-0 !h-full w-[272px] !bg-panel !pt-10">
              <button type="button" className="icon-btn absolute right-2 top-2" onClick={() => setOpen(false)} aria-label="Close menu"><X className="size-4" /></button>
              <Sidebar onNavigate={() => setOpen(false)} />
            </aside>
          </div>
        )}
        <main key={location.pathname.split("/").slice(0, 3).join("/")} className="route-in min-w-0 px-4 pb-24 pt-8 sm:px-6 lg:px-10">
          <div className="mx-auto w-full max-w-[1200px]">
            <Outlet />
          </div>
        </main>
      </div>
    </>
  );
}
