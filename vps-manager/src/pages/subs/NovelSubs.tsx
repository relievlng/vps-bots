// Novel's own subscriptions, read and written live in its MariaDB database through the agent on the VPS.
import { useCallback, useEffect, useState } from "react";
import { Ban, CalendarPlus, Database, History, KeyRound, Plus, RefreshCw, Search, Server, XCircle } from "lucide-react";
import { post } from "../../lib/api";
import { ago, date, dateTime } from "../../lib/format";
import { useCan } from "../../lib/session";
import { useConfirm, useToast } from "../../components/feedback";
import { Badge, Button, Card, Code, CopyButton, Empty, ErrorBox, Field, IconButton, Input, Loading, Modal, Notice, Select, Stat, TabPanel, Tabs, cx, table } from "../../components/ui";
import { DayPicker, errText, Expires, lengthText, Rise } from "./shared";
import { KeysResult } from "./KeysTab";

interface NovelOverview {
  subscriptions: { active: number; trials: number; basic: number; pro: number; lifetime: number; expiring: number; ended: number };
  keys: { unused: number; redeemed: number; revoked: number };
  tiers: Record<string, string>;
  trial_days: number;
}
interface NovelSub {
  guild_id: string; guild_name: string | null; tier: string; expires_at: number | null; source: string;
  granted_by: string | null; note: string | null; created_at: number; updated_at: number; active: boolean;
}
interface NovelKey {
  code: string; tier: string; days: number; note: string | null; created_by: string | null; created_at: number;
  redeemed_by: string | null; redeemed_guild: string | null; redeemed_at: number | null; revoked: boolean; redeemed_guild_name: string | null;
}
interface NovelLog {
  id: number; guild_id: string | null; guild_name: string | null; action: string; tier: string | null; days: number | null;
  actor_id: string | null; detail: string | null; created_at: number;
}

/** POST /api/bots/:id/subscriptions {op, ...}, re-run whenever `deps` change. */
function useNovel<T>(botId: string, op: string, args: Record<string, unknown>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await post<T>(`/bots/${botId}/subscriptions`, { op, ...args }));
      setError(null);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, op, ...deps]);
  useEffect(() => { load(); }, [load]);
  return { data, error, loading, reload: load };
}

const TIER_TONE: Record<string, "accent" | "info"> = { pro: "accent", basic: "info" };
const SOURCE_LABEL: Record<string, string> = { trial: "Trial", key: "Key", manual: "Granted" };

export function NovelSubs({ botId }: { botId: string }) {
  const [tab, setTab] = useState<"servers" | "keys" | "history">("servers");
  const [version, setVersion] = useState(0); // bump to reload everything after a change
  const overview = useNovel<NovelOverview>(botId, "overview", {}, [version]);
  const canEdit = useCan("admin");
  const [grant, setGrant] = useState<{ guild_id?: string; tier?: string } | null>(null);
  const [creatingKeys, setCreatingKeys] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const changed = () => setVersion((v) => v + 1);
  const o = overview.data;
  const tiers = o?.tiers || { basic: "Basic", pro: "Pro" };

  return (
    <div className="space-y-5">
      <Notice tone="accent" icon={Database}>
        Live from Novel's own database on the VPS: the same plans and keys as <Code>/subscription</Code> in Discord.
        Changes apply to the bot within about 20 seconds.
      </Notice>

      {overview.error ? <ErrorBox error={overview.error} onRetry={overview.reload} /> : (
        // The tiles stay mounted while the numbers load and reload ("…" until they arrive), so a reload doesn't replay their rise-in
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Rise i={0}><Stat label="Active servers" icon={Server} value={o ? o.subscriptions.active : "…"} sub={o ? `${o.subscriptions.lifetime} lifetime` : undefined} /></Rise>
          <Rise i={1}><Stat label="Pro" value={o ? o.subscriptions.pro : "…"} /></Rise>
          <Rise i={2}><Stat label="Basic" value={o ? o.subscriptions.basic : "…"} /></Rise>
          <Rise i={3}><Stat label="On trial" value={o ? o.subscriptions.trials : "…"} sub={o ? `${o.trial_days}-day trial for new servers` : undefined} /></Rise>
          <Rise i={4}><Stat label="Ending in 7 days" value={o ? o.subscriptions.expiring : "…"} tone={o && o.subscriptions.expiring ? "warn" : undefined} /></Rise>
          <Rise i={5}><Stat label="Unused keys" icon={KeyRound} value={o ? o.keys.unused : "…"} sub={o ? `${o.keys.redeemed} redeemed` : undefined} /></Rise>
        </div>
      )}

      <Card padded={false}>
        <div className="flex flex-wrap items-center gap-2 pr-3">
          <Tabs className="flex-1 border-b-0 px-2" value={tab} onChange={setTab}
            tabs={[{ id: "servers", label: "Servers", icon: Server }, { id: "keys", label: "Keys", icon: KeyRound }, { id: "history", label: "History", icon: History }]} />
          {canEdit && <>
            <Button size="sm" icon={KeyRound} onClick={() => setCreatingKeys(true)}>Create keys</Button>
            <Button size="sm" variant="primary" icon={CalendarPlus} onClick={() => setGrant({})}>Grant plan</Button>
          </>}
        </div>
        <div className="border-t border-line">
          <TabPanel value={tab} order={["servers", "keys", "history"]}>
            {tab === "servers" && <ServersList botId={botId} version={version} tiers={tiers} onGrant={(s) => setGrant({ guild_id: s.guild_id, tier: s.tier })} onChanged={changed} />}
            {tab === "keys" && <KeysList botId={botId} version={version} tiers={tiers} onChanged={changed} />}
            {tab === "history" && <HistoryList botId={botId} version={version} tiers={tiers} />}
          </TabPanel>
        </div>
      </Card>

      {grant && <GrantModal botId={botId} tiers={tiers} initial={grant} onClose={() => setGrant(null)} onDone={() => { setGrant(null); changed(); }} />}
      {creatingKeys && <CreateKeysModal botId={botId} tiers={tiers} onClose={() => setCreatingKeys(false)} onDone={(c) => { setCreatingKeys(false); setCodes(c); changed(); }} />}
      {codes && <KeysResult codes={codes} onClose={() => setCodes(null)} />}
    </div>
  );
}

function ServersList({ botId, version, tiers, onGrant, onChanged }:
  { botId: string; version: number; tiers: Record<string, string>; onGrant: (s: NovelSub) => void; onChanged: () => void }) {
  const canEdit = useCan("admin");
  const toast = useToast();
  const confirm = useConfirm();
  const [status, setStatus] = useState("all");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 400);
    return () => clearTimeout(t);
  }, [q]);
  const { data, error, loading, reload } = useNovel<{ subscriptions: NovelSub[] }>(botId, "list", { status, q: query || undefined }, [status, query, version]);

  const end = async (s: NovelSub) => {
    if (!(await confirm({ title: `End the plan on ${s.guild_name || s.guild_id}?`, body: "Novel's paid features lock on that server right away. Its settings are kept, so a new key or grant brings everything back.", confirmLabel: "End plan", danger: true }))) return;
    try {
      await post(`/bots/${botId}/subscriptions`, { op: "end", guild_id: s.guild_id, note: "ended from the control panel" });
      toast("success", "Plan ended");
      onChanged();
    } catch (e) {
      toast("error", errText(e));
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Server name or ID…" className="pl-9" />
        </div>
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-auto min-w-40">
          <option value="all">All</option>
          <option value="active">Active</option>
          <option value="trial">On trial</option>
          <option value="expiring">Ending in 7 days</option>
          <option value="ended">Ended</option>
        </Select>
        <IconButton icon={RefreshCw} label="Refresh" onClick={reload} className={loading ? "animate-spin" : ""} />
      </div>
      {error ? <ErrorBox error={error} onRetry={reload} className="m-4" /> : loading && !data ? <Loading label="Asking Novel's database" /> : !data?.subscriptions.length ? (
        <Empty icon={Server} title="No servers here" />
      ) : (
        <div className={cx(table.wrap, loading && "opacity-60")}>
          <table className={table.table}>
            <thead>
              <tr>
                <th className={table.th}>Server</th>
                <th className={table.th}>Plan</th>
                <th className={table.th}>From</th>
                <th className={table.th}>Ends</th>
                <th className={table.th}>Note</th>
                <th className={table.th} />
              </tr>
            </thead>
            <tbody>
              {data.subscriptions.map((s) => (
                <tr key={s.guild_id} className={cx(table.tr, !s.active && "opacity-60")}>
                  <td className={table.td}>
                    <div className="font-medium">{s.guild_name || <span className="text-faint">Unknown server</span>}</div>
                    <div className="font-mono text-xs text-faint">{s.guild_id}</div>
                  </td>
                  <td className={table.td}>
                    <div className="flex items-center gap-1.5">
                      <Badge tone={s.active ? TIER_TONE[s.tier] || "neutral" : "bad"}>{tiers[s.tier] || s.tier}</Badge>
                      {!s.active && <span className="text-xs text-bad">ended</span>}
                    </div>
                  </td>
                  <td className={cx(table.td, "text-dim")}>{SOURCE_LABEL[s.source] || s.source}</td>
                  <td className={table.td}><Expires at={s.expires_at} /></td>
                  <td className={cx(table.td, "max-w-56 truncate text-dim")} title={s.note || ""}>{s.note || "—"}</td>
                  <td className={cx(table.td, "whitespace-nowrap text-right")}>
                    {canEdit && <>
                      <IconButton icon={CalendarPlus} label="Add time" onClick={() => onGrant(s)} />
                      {s.active && <IconButton icon={XCircle} label="End plan" onClick={() => end(s)} />}
                    </>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function KeysList({ botId, version, tiers, onChanged }: { botId: string; version: number; tiers: Record<string, string>; onChanged: () => void }) {
  const canEdit = useCan("admin");
  const toast = useToast();
  const confirm = useConfirm();
  const [status, setStatus] = useState("unused");
  const { data, error, loading, reload } = useNovel<{ keys: NovelKey[] }>(botId, "keys", { status }, [status, version]);

  const revoke = async (k: NovelKey) => {
    if (!(await confirm({ title: "Revoke this key?", body: <>Nobody will be able to redeem <Code>{k.code}</Code>.</>, confirmLabel: "Revoke", danger: true }))) return;
    try {
      const res = await post<{ revoked: boolean }>(`/bots/${botId}/subscriptions`, { op: "revoke_key", code: k.code });
      if (res.revoked) toast("success", "Key revoked");
      else toast("error", "It was already used, so it can't be revoked");
      onChanged();
    } catch (e) {
      toast("error", errText(e));
    }
  };

  return (
    <>
      <div className="flex items-center gap-2 border-b border-line p-3">
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-auto min-w-36">
          <option value="unused">Unused</option>
          <option value="redeemed">Redeemed</option>
          <option value="revoked">Revoked</option>
          <option value="all">All</option>
        </Select>
        <div className="flex-1" />
        <IconButton icon={RefreshCw} label="Refresh" onClick={reload} className={loading ? "animate-spin" : ""} />
      </div>
      {error ? <ErrorBox error={error} onRetry={reload} className="m-4" /> : loading && !data ? <Loading label="Asking Novel's database" /> : !data?.keys.length ? (
        <Empty icon={KeyRound} title={status === "unused" ? "No unused keys" : "No keys here"} />
      ) : (
        <div className={cx(table.wrap, loading && "opacity-60")}>
          <table className={table.table}>
            <thead>
              <tr>
                <th className={table.th}>Key</th>
                <th className={table.th}>Plan</th>
                <th className={table.th}>Length</th>
                <th className={table.th}>Note</th>
                <th className={table.th}>Used on</th>
                <th className={table.th} />
              </tr>
            </thead>
            <tbody>
              {data.keys.map((k) => (
                <tr key={k.code} className={table.tr}>
                  <td className={table.td}>
                    <div className="flex items-center gap-1">
                      <span className={cx("font-mono text-[13px]", k.revoked && "line-through text-faint")}>{k.code}</span>
                      {!k.redeemed_at && !k.revoked && <CopyButton text={k.code} label="" />}
                    </div>
                    <div className="text-xs text-faint">made {ago(k.created_at)}</div>
                  </td>
                  <td className={table.td}><Badge tone={TIER_TONE[k.tier] || "neutral"}>{tiers[k.tier] || k.tier}</Badge></td>
                  <td className={table.td}>{lengthText(k.days)}</td>
                  <td className={cx(table.td, "max-w-48 truncate text-dim")} title={k.note || ""}>{k.note || "—"}</td>
                  <td className={table.td}>
                    {k.revoked ? <Badge tone="bad">Revoked</Badge> : k.redeemed_at ? (
                      <div className="leading-tight">
                        <div>{k.redeemed_guild_name || k.redeemed_guild}</div>
                        <div className="text-xs text-faint">{date(k.redeemed_at)}</div>
                      </div>
                    ) : <span className="text-faint">not used</span>}
                  </td>
                  <td className={cx(table.td, "text-right")}>
                    {canEdit && !k.redeemed_at && !k.revoked && <IconButton icon={Ban} label="Revoke key" onClick={() => revoke(k)} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

const LOG_LABEL: Record<string, string> = { trial: "Trial started", grant: "Granted", redeem: "Key redeemed", end: "Ended", keys: "Keys created" };

function HistoryList({ botId, version, tiers }: { botId: string; version: number; tiers: Record<string, string> }) {
  const { data, error, loading, reload } = useNovel<{ log: NovelLog[] }>(botId, "log", { limit: 200 }, [version]);
  if (error) return <ErrorBox error={error} onRetry={reload} className="m-4" />;
  if (loading && !data) return <Loading label="Asking Novel's database" />;
  if (!data?.log.length) return <Empty icon={History} title="Nothing yet" />;
  return (
    <ul className="divide-y divide-line">
      {data.log.map((l) => (
        <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-sm">
          <span className="font-medium">{LOG_LABEL[l.action] || l.action}</span>
          {l.tier && <Badge tone={TIER_TONE[l.tier] || "neutral"}>{tiers[l.tier] || l.tier}</Badge>}
          {l.days != null && l.action !== "end" && <span className="text-dim">{lengthText(l.days)}</span>}
          <span className="min-w-0 flex-1 truncate text-dim">
            {l.guild_name || l.guild_id || ""}{l.detail ? <span className="text-faint"> · {l.detail}</span> : null}
          </span>
          <span className="text-xs text-faint" title={dateTime(l.created_at)}>{ago(l.created_at)}</span>
        </li>
      ))}
    </ul>
  );
}

function GrantModal({ botId, tiers, initial, onClose, onDone }:
  { botId: string; tiers: Record<string, string>; initial: { guild_id?: string; tier?: string }; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [guildId, setGuildId] = useState(initial.guild_id || "");
  const [tier, setTier] = useState(initial.tier || "pro");
  const [days, setDays] = useState(30);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ status: { label?: string } }>(`/bots/${botId}/subscriptions`, { op: "grant", guild_id: guildId.trim(), tier, days, note: note || "control panel" });
      toast("success", `Done. Now: ${res.status?.label || "updated"}`);
      onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={initial.guild_id ? "Add time" : "Grant a plan"}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" icon={Plus} loading={busy} onClick={submit} disabled={!/^\d{15,21}$/.test(guildId.trim())}>Grant</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        <Field label="Discord server ID"><Input value={guildId} onChange={(e) => setGuildId(e.target.value)} disabled={!!initial.guild_id} inputMode="numeric" placeholder="1579060612581949602" /></Field>
        <Field label="Plan">
          <Select value={tier} onChange={(e) => setTier(e.target.value)}>
            {Object.entries(tiers).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </Field>
        <Field label="Length" hint="Added on top of a running plan of the same tier; a different or ended plan starts from now.">
          <DayPicker value={days} onChange={setDays} options={[30, 90, 365, 0]} />
        </Field>
        <Field label="Note"><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional, e.g. the order number" /></Field>
      </div>
    </Modal>
  );
}

function CreateKeysModal({ botId, tiers, onClose, onDone }: { botId: string; tiers: Record<string, string>; onClose: () => void; onDone: (codes: string[]) => void }) {
  const [tier, setTier] = useState("pro");
  const [days, setDays] = useState(30);
  const [count, setCount] = useState(1);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ codes: string[] }>(`/bots/${botId}/subscriptions`, { op: "create_keys", tier, days, count, note: note || null });
      onDone(res.codes);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title="Create Novel keys"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={submit}>Create {count > 1 ? `${count} keys` : "key"}</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        <p className="text-sm text-dim">Members redeem these with <Code>/subscription key:</Code> in their server.</p>
        <Field label="Plan">
          <Select value={tier} onChange={(e) => setTier(e.target.value)}>
            {Object.entries(tiers).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </Field>
        <Field label="Length each key gives"><DayPicker value={days} onChange={setDays} options={[30, 90, 365, 0]} /></Field>
        <div className="grid gap-4 sm:grid-cols-[8rem_1fr]">
          <Field label="How many"><Input type="number" min={1} max={100} value={count} onChange={(e) => setCount(Math.min(100, Math.max(1, Number(e.target.value) || 1)))} /></Field>
          <Field label="Note"><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" /></Field>
        </div>
      </div>
    </Modal>
  );
}
