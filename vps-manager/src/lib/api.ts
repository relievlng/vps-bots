import { useCallback, useEffect, useRef, useState } from "react";

/** Where the panel (VPS Manager) lives: "/", the root of its own site (winksleftnut.men) */
export const BASE = import.meta.env.BASE_URL;

/** This tab's note of the page a logged-out visit was heading for, so the login can end there */
const RETURN_KEY = "vps-manager:return-to";

export class ApiError extends Error {
  constructor(public status: number, message: string, public agent = false, public data: any = null) {
    super(message);
  }
}

/** Not logged in: the panel's login page (Discord, through the 048 bot). */
function toLogin(login?: string) {
  const url = new URL(login || BASE + "login", location.origin);
  if (!url.pathname.startsWith(BASE)) url.searchParams.set("next", location.pathname + location.search);
  // Discord's login always comes back to the front page, so note where this visit was going (takeReturnTo picks it up)
  const here = location.pathname + location.search;
  try {
    if (here === BASE) sessionStorage.removeItem(RETURN_KEY);
    else sessionStorage.setItem(RETURN_KEY, here);
  } catch { /* storage is switched off: the login ends on the front page */ }
  location.href = url.toString();
}

/** The page a login was started from, once: an address inside this site, or null. */
export function takeReturnTo(): string | null {
  let to: string | null = null;
  try {
    to = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
  } catch { /* storage is switched off */ }
  if (!to || !to.startsWith("/") || to.startsWith("//") || to.includes("\\")) return null;
  return /^\/(login|auth|api)(\/|\?|$)/.test(to) ? null : to;
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${BASE}api${path}`, {
    method: opts.method || (opts.body !== undefined ? "POST" : "GET"),
    headers: opts.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !location.pathname.startsWith(BASE + "login")) {
    toLogin(data.login);
    throw new ApiError(401, "Not logged in");
  }
  if (!res.ok) throw new ApiError(res.status, data.error || `Request failed (${res.status})`, !!data.agent, data);
  return data as T;
}

export const post = <T = any>(path: string, body: unknown = {}) => api<T>(path, { method: "POST", body });
export const patch = <T = any>(path: string, body: unknown) => api<T>(path, { method: "PATCH", body });
export const put = <T = any>(path: string, body: unknown) => api<T>(path, { method: "PUT", body });
export const del = <T = any>(path: string) => api<T>(path, { method: "DELETE" });

/**
 * Loads `path` (null = don't load). With `interval`, reloads every N ms while the tab is visible.
 * Keeps showing the last data while reloading.
 */
export function useApi<T = any>(path: string | null, { interval }: { interval?: number } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(!!path);
  const current = useRef(path);
  current.current = path;

  const reload = useCallback(async () => {
    if (!path) return;
    try {
      const d = await api<T>(path);
      if (current.current === path) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (current.current === path) setError(e as ApiError);
    } finally {
      if (current.current === path) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    setLoading(!!path);
    setData(null);
    setError(null);
    reload();
  }, [reload, path]);

  useEffect(() => {
    if (!interval || !path) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, interval);
    return () => clearInterval(t);
  }, [interval, reload, path]);

  return { data, error, loading, reload, setData };
}
