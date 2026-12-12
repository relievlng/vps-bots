// Discord webhook alerts (bot down / back up, deploys, failed actions, subscriptions ending).
import type { Env } from "../env";
import { getSetting } from "./util";

export interface Alert {
  title: string;
  description?: string;
  color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  url?: string;
}

export async function alert(env: Env, a: Alert, webhookOverride?: string): Promise<boolean> {
  const webhook = webhookOverride ?? (await getSetting(env.DB, "alert_webhook"));
  if (!webhook) return false;
  try {
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: env.APP_NAME || "VPS Manager",
        embeds: [{
          title: a.title.slice(0, 250),
          description: a.description?.slice(0, 2000),
          color: a.color ?? 0x6366f1,
          fields: a.fields,
          url: a.url ?? env.PUBLIC_URL,
          timestamp: new Date().toISOString(),
        }],
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
