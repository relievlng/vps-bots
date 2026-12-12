import { createContext, useContext, type ReactNode } from "react";
import { useApi } from "./api";

export type Role = "owner" | "admin" | "viewer";
export interface Me {
  user: { id: string; username: string; avatar: string | null; role: Role };
  app: { name: string; version: string; publicUrl: string; base: string };
  /** Novel's top bar: its Verifications / Bot links for this person, and the Christmas look */
  novel: { shared: boolean; owner: boolean; staff: boolean; season: string };
  config: { github: boolean; webhookSecret: boolean; ownersFromEnv: number };
}

const RANK: Record<Role, number> = { viewer: 1, admin: 2, owner: 3 };
const MeCtx = createContext<Me | null>(null);
const OverviewCtx = createContext<ReturnType<typeof useApi<Overview>> | null>(null);

export interface Component { name: string; key?: string; restart?: boolean; shared?: boolean; optional: boolean; running: boolean; pids: number[]; startedAt: number | null; memory: number; cpu: number }
export interface GitInfo {
  isRepo: boolean; branch: string | null; wantBranch: string;
  commit?: { hash: string; short: string; subject: string; author: string; date: number } | null;
  remote?: string | null; repo?: string | null; dirty?: number; ahead?: number | null; behind?: number | null; fetchedAt?: number | null; error?: string;
}
export interface Bot {
  id: string; name: string; description: string; language: string | null; kind: string; path: string;
  links: { label: string; url: string }[]; actions: string[]; subscriptions: string | null; logs: number;
  state: "running" | "partial" | "stopped" | "unknown"; components: Component[]; memory: number; cpu: number; startedAt: number | null;
  git: GitInfo | null; job: Job | null;
  settings: { autoDeploy: boolean; alerts: boolean; notes: string; repo: string | null; branch: string | null; webhookId: number | null };
  billing: Billing | null;
  /** Payment mode (bots.json "payment"): null when the bot doesn't have it */
  payment?: Payment | null;
}
/** While on, the bot stays online but every message, panel and reply of its bots says the payment wasn't received (notice), and no logs */
export interface Payment { on: boolean; since: string | null; by: string | null; notice: string; error?: string; progress?: PaymentProgress | null }
/** How far the bot is with every message it ever posted: swapping them for the notice, or putting them back */
export interface PaymentProgress {
  phase: "swapping" | "swapped" | "restoring" | "restored"; total: number; done: number; already: number; failed: number;
  skipped: number; channels: number; started: string | null; updated: string | null; finished: string | null;
}
export interface Billing {
  subscriptionId: number | null; enforce: boolean; graceDays: number; autoResume: boolean; suspendedAt: number | null;
  state: "none" | "paid" | "due_soon" | "grace" | "unpaid"; paidUntil: number | null; offAt: number | null; status: string | null;
  customer: string | null; product: string | null; plan: string | null; priceCents: number | null; currency: string | null;
}
export interface Job {
  id: string; botId: string; action: string; status: "running" | "success" | "failed" | "queued"; meta?: any;
  startedAt: number; finishedAt: number | null; error: string | null; result: any;
}
export interface JobRow {
  id: number; job_id: string; bot_id: string; action: string; trigger: string; username: string | null; status: string;
  commit_from: string | null; commit_to: string | null; error: string | null; started_at: number; finished_at: number | null;
  detail?: string | null;
}
export interface SystemInfo {
  hostname: string; platform: string; cpuModel: string; cores: number; cpu: number | null;
  memory: { total: number; free: number; used: number }; disks: { mount: string; total: number; free: number; used: number }[];
  uptime: number; node: string; time: number;
}
export interface Overview {
  agent: { ok: boolean; version?: string; error?: string };
  system: SystemInfo | null; bots: Bot[]; recentJobs: JobRow[]; stale: boolean; staleAt?: number;
}

export function SessionProvider({ me, children }: { me: Me; children: ReactNode }) {
  const overview = useApi<Overview>("/overview", { interval: 10_000 });
  return (
    <MeCtx.Provider value={me}>
      <OverviewCtx.Provider value={overview}>{children}</OverviewCtx.Provider>
    </MeCtx.Provider>
  );
}

export function useMe(): Me {
  const me = useContext(MeCtx);
  if (!me) throw new Error("SessionProvider missing");
  return me;
}

/** True if the logged-in user has at least this role. */
export function useCan(role: Role): boolean {
  return RANK[useMe().user.role] >= RANK[role];
}

export function useOverview() {
  const o = useContext(OverviewCtx);
  if (!o) throw new Error("SessionProvider missing");
  return o;
}
