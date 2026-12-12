import type { Env } from "../env";
import { hmacHex, safeEqual } from "./util";

export async function verifyWebhook(env: Env, raw: string, signature: string | undefined): Promise<boolean> {
  if (!env.GITHUB_WEBHOOK_SECRET || !signature?.startsWith("sha256=")) return false;
  return safeEqual(`sha256=${await hmacHex(env.GITHUB_WEBHOOK_SECRET, raw)}`, signature);
}

export async function gh<T = any>(env: Env, path: string, init: RequestInit = {}): Promise<T> {
  if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN isn't set in .env");
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "bot-control-panel",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
  if (res.status === 204) return undefined as T;
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GitHub: ${data?.message || res.status}${data?.errors?.[0]?.message ? ` (${data.errors[0].message})` : ""}`);
  return data as T;
}

export function webhookUrl(env: Env) {
  return `${env.PUBLIC_URL.replace(/\/+$/, "")}/api/github/webhook`;
}

/** Creates the push webhook on the repo, or reuses one that already points at this panel. Returns its id. */
export async function ensureWebhook(env: Env, repo: string): Promise<number> {
  if (!env.GITHUB_WEBHOOK_SECRET) throw new Error("GITHUB_WEBHOOK_SECRET isn't set in .env");
  const url = webhookUrl(env);
  const hooks = await gh<any[]>(env, `/repos/${repo}/hooks?per_page=100`);
  const config = { url, content_type: "json", secret: env.GITHUB_WEBHOOK_SECRET, insecure_ssl: "0" };
  // A hook made before the move to winksleftnut.men still points at an old address. Move that one to the new address
  // instead of adding a second hook, which would send every push (and so every deploy) twice.
  const OLD_URLS = ["https://panel.logicoce.com/control/api/github/webhook", "https://control.logicoce.com/api/github/webhook"];
  const existing = hooks.find((h) => h.config?.url === url) ?? hooks.find((h) => OLD_URLS.includes(String(h.config?.url).replace(/\/+$/, "")));
  if (existing) {
    await gh(env, `/repos/${repo}/hooks/${existing.id}`, { method: "PATCH", body: JSON.stringify({ active: true, events: ["push"], config }) });
    return existing.id;
  }
  const hook = await gh<{ id: number }>(env, `/repos/${repo}/hooks`, {
    method: "POST",
    body: JSON.stringify({ name: "web", active: true, events: ["push"], config }),
  });
  return hook.id;
}
