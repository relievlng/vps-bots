import { useState } from "react";
import { Activity, History, Search, ShieldCheck } from "lucide-react";
import { useApi } from "../lib/api";
import { ago, dateTime } from "../lib/format";
import { useCan, useOverview, type JobRow } from "../lib/session";
import { Card, Empty, ErrorBox, Input, Loading, PageHeader, Select, TabPanel, Tabs, cx, table } from "../components/ui";
import { RecentJobs } from "./Overview";

interface AuditEntry { id: number; at: number; user_id: string | null; username: string | null; action: string; target: string | null; detail: string | null; ip: string | null }

export function ActivityPage() {
  const [tab, setTab] = useState<"jobs" | "audit">("jobs");
  return (
    <>
      <PageHeader title="Activity" subtitle="Everything run on the VPS, and everything changed in the panel." />
      <Tabs tabs={[{ id: "jobs", label: "Bot actions", icon: History }, { id: "audit", label: "Audit log", icon: ShieldCheck }]} value={tab} onChange={setTab} className="mb-6" />
      <TabPanel value={tab} order={["jobs", "audit"]}>
        {tab === "jobs" ? <Jobs /> : <Audit />}
      </TabPanel>
    </>
  );
}

function Jobs() {
  const { data: o } = useOverview();
  const [bot, setBot] = useState("");
  const { data, error, loading } = useApi<{ jobs: JobRow[] }>(`/jobs?limit=200${bot ? `&bot=${bot}` : ""}`, { interval: 15_000 });
  return (
    <Card padded={false} actions={
      <Select value={bot} onChange={(e) => setBot(e.target.value)} className="w-auto">
        <option value="">All bots</option>
        {(o?.bots || []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </Select>
    } title="Starts, stops, restarts, updates" icon={Activity}>
      {error ? <ErrorBox error={error} className="m-4" /> : loading && !data ? <Loading /> : <RecentJobs jobs={data?.jobs || []} showBot={!bot} />}
    </Card>
  );
}

const ACTION_LABEL: Record<string, string> = {
  login: "Logged in", login_denied: "Login refused", "github.push": "GitHub push",
  "bot.token_show": "Showed a bot token", "screens.view": "Viewed screens", "screens.control": "Took control of a screen", "bot.token_copy": "Copied a bot token",
};

function Audit() {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const canAdmin = useCan("admin");
  const { data, error, loading } = useApi<{ entries: AuditEntry[] }>(`/audit?limit=300${query ? `&q=${encodeURIComponent(query)}` : ""}`);
  return (
    <Card padded={false}>
      <form className="flex gap-2 border-b border-line p-3" onSubmit={(e) => { e.preventDefault(); setQuery(q); }}>
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by action, target or person" className="pl-9" />
        </div>
      </form>
      {error ? <ErrorBox error={error} className="m-4" /> : loading && !data ? <Loading /> : !data?.entries.length ? (
        <Empty icon={ShieldCheck} title="Nothing logged" />
      ) : (
        <div className={table.wrap}>
          <table className={table.table}>
            <thead><tr>{["When", "Who", "What", "On", "Details", ...(canAdmin ? ["IP"] : [])].map((h) => <th key={h} className={table.th}>{h}</th>)}</tr></thead>
            <tbody>
              {data.entries.map((e) => (
                <tr key={e.id} className={table.tr}>
                  <td className={cx(table.td, "whitespace-nowrap text-dim")} title={dateTime(e.at)}>{ago(e.at)}</td>
                  <td className={cx(table.td, "whitespace-nowrap")}>{e.username || "—"}</td>
                  <td className={cx(table.td, "whitespace-nowrap font-medium", e.action === "login_denied" && "text-bad")}>{ACTION_LABEL[e.action] || e.action}</td>
                  <td className={cx(table.td, "font-mono text-xs text-dim")}>{e.target || "—"}</td>
                  <td className={cx(table.td, "max-w-md truncate text-xs text-dim")} title={e.detail || ""}>{e.detail || ""}</td>
                  {canAdmin && <td className={cx(table.td, "font-mono text-xs text-faint")}>{e.ip || ""}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
