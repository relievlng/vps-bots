import { Link } from "react-router";
import { Activity, AlertTriangle, CreditCard, KeyRound, Package, Plus, TrendingUp, Users, Wallet } from "lucide-react";
import { useApi } from "../../lib/api";
import { ago, money } from "../../lib/format";
import { Button, Card, Empty, ErrorBox, Loading, Stat } from "../../components/ui";
import { Expires, Rise } from "./shared";

interface Stats {
  byProduct: { id: string; name: string; active: number }[];
  mrr: { currency: string; mrr: number }[];
  revenue30: { currency: string; total: number }[];
  revenueAll: { currency: string; total: number; n: number }[];
  months: { month: string; currency: string; total: number }[];
  expiring: { id: number; expires_at: number; guild_id: string | null; product_name: string; plan_name: string | null; customer_name: string | null }[];
  counts: { active: number; trials: number; new30: number; customers: number; unused_keys: number; products: number };
  recent: { id: number; subscription_id: number; at: number; actor: string | null; action: string; detail: string | null; product_id: string }[];
}

function moneyList(list: { currency: string; total?: number; mrr?: number }[], key: "total" | "mrr"): string {
  const parts = list.filter((x) => (x[key] ?? 0) > 0).map((x) => money(Math.round(x[key] ?? 0), x.currency));
  return parts.length ? parts.join(" + ") : money(0);
}

/** Revenue per month for the last 12 months, in the currency with the most revenue. */
function RevenueChart({ months }: { months: Stats["months"] }) {
  const totals = new Map<string, number>();
  for (const m of months) totals.set(m.currency, (totals.get(m.currency) || 0) + m.total);
  const currency = [...totals.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "USD";
  const now = new Date();
  const buckets = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - 11 + i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const total = months.filter((m) => m.month === key && m.currency === currency).reduce((a, m) => a + m.total, 0);
    return { key, label: d.toLocaleDateString(undefined, { month: "short" }), long: d.toLocaleDateString(undefined, { month: "long", year: "numeric" }), total };
  });
  const max = Math.max(...buckets.map((b) => b.total), 0);
  if (max === 0) {
    return <Empty icon={TrendingUp} title="No payments recorded yet">Record payments on subscriptions or on the Payments tab and they show up here.</Empty>;
  }
  // nice round top for the axis
  const step = Math.pow(10, Math.floor(Math.log10(max)));
  const top = Math.ceil(max / step) * step;
  const W = 640, H = 220, L = 64, R = 8, T = 10, B = 26;
  const plotW = W - L - R, plotH = H - T - B;
  const bw = plotW / buckets.length;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(top * f));
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={`Revenue per month in ${currency}`}>
      {ticks.map((t) => {
        const y = T + plotH - (t / top) * plotH;
        return (
          <g key={t}>
            <line x1={L} x2={W - R} y1={y} y2={y} stroke="var(--color-line)" strokeDasharray={t === 0 ? undefined : "3 4"} />
            <text x={L - 8} y={y + 4} textAnchor="end" fontSize="11" fill="var(--color-dim)" className="num">{money(t, currency)}</text>
          </g>
        );
      })}
      {buckets.map((b, i) => {
        const h = (b.total / top) * plotH;
        const x = L + i * bw + bw * 0.18;
        const w = bw * 0.64;
        const y = T + plotH - h;
        const r = Math.min(3, h);
        const base = T + plotH;
        return (
          <g key={b.key}>
            {h > 0 && (
              <path d={`M${x},${base} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${base} Z`}
                fill="var(--color-accent)" opacity={i === buckets.length - 1 ? 1 : 0.75}>
                <title>{`${b.long}: ${money(b.total, currency)}`}</title>
              </path>
            )}
            <rect x={L + i * bw} y={T} width={bw} height={plotH} fill="transparent">
              <title>{`${b.long}: ${money(b.total, currency)}`}</title>
            </rect>
            <text x={L + i * bw + bw / 2} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--color-dim)">{b.label}</text>
          </g>
        );
      })}
    </svg>
  );
}

const EVENT_LABEL: Record<string, string> = {
  created: "Created", extended: "Extended", "made lifetime": "Made lifetime", cancelled: "Cancelled", revoked: "Revoked",
  expired: "Expired", payment: "Payment", edited: "Edited", "created with key": "Created with a key", "extended with key": "Extended with a key",
};

export function OverviewTab({ onGoto }: { onGoto: (tab: string) => void }) {
  const { data, error, loading, reload } = useApi<Stats>("/subs/stats", { interval: 60_000 });
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!data) return null;
  const c = data.counts;

  if (!c.products) {
    return (
      <Card>
        <Empty icon={Package} title="Set up your first product"
          action={<Button variant="primary" icon={Plus} onClick={() => onGoto("products")}>Create a product</Button>}>
          A product is a bot you sell (for example Server Manager or VoidBots). Give it plans with prices, then sell
          subscriptions or generate license keys that the bot checks through the license API.
        </Empty>
      </Card>
    );
  }

  // The tiles rise in one after the other when the numbers arrive, then the two rows of cards under them.
  // Nothing here is keyed on the data, so the 60-second refresh doesn't replay it.
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <Rise i={0}><Stat label="Active" icon={CreditCard} value={c.active} sub={`${c.new30} new in 30 days`} /></Rise>
        <Rise i={1}><Stat label="Trials" icon={Activity} value={c.trials} /></Rise>
        <Rise i={2}><Stat label="Monthly recurring" icon={TrendingUp} value={<span className="text-xl">{moneyList(data.mrr, "mrr")}</span>} sub="auto-renewing plans" /></Rise>
        <Rise i={3}><Stat label="Last 30 days" icon={Wallet} value={<span className="text-xl">{moneyList(data.revenue30, "total")}</span>} sub={`all time ${moneyList(data.revenueAll, "total")}`} /></Rise>
        <Rise i={4}><Stat label="Customers" icon={Users} value={c.customers} /></Rise>
        <Rise i={5}><Stat label="Unused keys" icon={KeyRound} value={c.unused_keys} /></Rise>
      </div>

      <div className="rise-in grid gap-6 lg:grid-cols-3" style={{ animationDelay: "270ms" }}>
        <Card title="Revenue by month" subtitle="Payments recorded in the panel, last 12 months" className="lg:col-span-2">
          <RevenueChart months={data.months} />
        </Card>
        <Card title="Active by product" padded={false}>
          <ul className="divide-y divide-line">
            {data.byProduct.map((p) => {
              const max = Math.max(...data.byProduct.map((x) => x.active), 1);
              return (
                <li key={p.id} className="px-5 py-3">
                  <div className="flex items-center justify-between gap-3 text-sm">
                    <span className="truncate">{p.name}</span>
                    <span className="num font-medium">{p.active}</span>
                  </div>
                  <div className="meter mt-2">
                    <div className="meter-fill" style={{ width: `${(p.active / max) * 100}%` }} />
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      </div>

      <div className="rise-in grid gap-6 lg:grid-cols-2" style={{ animationDelay: "315ms" }}>
        <Card title="Ending in the next 7 days" icon={AlertTriangle} padded={false}>
          {data.expiring.length ? (
            <ul className="divide-y divide-line">
              {data.expiring.map((s) => (
                <li key={s.id}>
                  <Link to={`/subscriptions/${s.id}`} className="flex items-center gap-3 px-5 py-3 transition-colors hover:bg-white/[0.04]">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">{s.customer_name || (s.guild_id ? `Server ${s.guild_id}` : `Subscription #${s.id}`)}</div>
                      <div className="truncate text-xs text-dim">{s.product_name}{s.plan_name ? ` · ${s.plan_name}` : ""}</div>
                    </div>
                    <div className="text-right text-sm"><Expires at={s.expires_at} /></div>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <Empty title="Nothing ends this week" />
          )}
        </Card>
        <Card title="Recent changes" padded={false}>
          {data.recent.length ? (
            <ul className="divide-y divide-line">
              {data.recent.map((e) => (
                <li key={e.id}>
                  <Link to={`/subscriptions/${e.subscription_id}`} className="flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-white/[0.04]">
                    <span className="size-1.5 shrink-0 rounded-full bg-white/50" />
                    <div className="min-w-0 flex-1 text-sm">
                      <span className="font-medium">{EVENT_LABEL[e.action] || e.action}</span>
                      <span className="text-dim"> · #{e.subscription_id} · {e.product_id}</span>
                      {e.actor && <span className="text-faint"> · {e.actor}</span>}
                    </div>
                    <span className="shrink-0 text-xs text-faint">{ago(e.at)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <Empty title="No changes yet" />
          )}
        </Card>
      </div>
    </div>
  );
}
