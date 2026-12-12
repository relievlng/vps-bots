import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { CreditCard, Plus, Search } from "lucide-react";
import { post, useApi } from "../../lib/api";
import { money } from "../../lib/format";
import { useCan } from "../../lib/session";
import { useToast } from "../../components/feedback";
import { Button, Card, Code, Empty, ErrorBox, Field, Input, Loading, Modal, Select, TabPanel, Textarea, Toggle, cx, table } from "../../components/ui";
import { centsToInput, DayPicker, errText, Expires, StatusBadge, useProducts, type Customer, type Plan, type Product, type SubRow } from "./shared";

const STATUSES = [
  ["all", "All"], ["active", "Active"], ["trial", "Trial"], ["expiring", "Ending in 7 days"], ["past_due", "Past due"],
  ["cancelled", "Cancelled"], ["expired", "Expired"],
] as const;

export function SubsTab() {
  const navigate = useNavigate();
  const canEdit = useCan("admin");
  const [product, setProduct] = useState("");
  const [status, setStatus] = useState("all");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  const params = new URLSearchParams();
  if (product) params.set("product", product);
  if (status !== "all") params.set("status", status);
  if (query) params.set("q", query);
  const { data, error, loading, reload } = useApi<{ subscriptions: SubRow[] }>(`/subscriptions?${params}`);
  const products = useProducts();

  return (
    <Card padded={false}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search customer, server ID, notes…" className="pl-9" />
        </div>
        <Select value={product} onChange={(e) => setProduct(e.target.value)} className="w-auto min-w-40">
          <option value="">All products</option>
          {products.data?.products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-auto min-w-40">
          {STATUSES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </Select>
        {canEdit && <Button variant="primary" icon={Plus} onClick={() => setCreating(true)} disabled={!products.data?.products.length}>New subscription</Button>}
      </div>
      {error ? <ErrorBox error={error} onRetry={reload} className="m-4" /> : loading && !data ? <Loading /> : !data?.subscriptions.length ? (
        <Empty icon={CreditCard} title={query || product || status !== "all" ? "Nothing matches these filters" : "No subscriptions yet"}>
          {!products.data?.products.length ? "Create a product with plans first (Products & plans tab)." : "Add one by hand, or let customers redeem license keys through your bot."}
        </Empty>
      ) : (
        <div className={table.wrap}>
          <table className={table.table}>
            <thead>
              <tr>
                <th className={table.th}>Customer</th>
                <th className={table.th}>Product · plan</th>
                <th className={table.th}>Server</th>
                <th className={table.th}>Status</th>
                <th className={table.th}>Ends</th>
                <th className={cx(table.th, "text-right")}>Price</th>
              </tr>
            </thead>
            <tbody>
              {data.subscriptions.map((s) => (
                <tr key={s.id} className={cx(table.tr, "cursor-pointer")} onClick={() => navigate(`/subscriptions/${s.id}`)}>
                  <td className={table.td}>
                    <div className="font-medium">{s.customer_name || <span className="text-faint">No customer</span>}</div>
                    <div className="text-xs text-faint">#{s.id}{s.customer_discord ? ` · ${s.customer_discord}` : ""}</div>
                  </td>
                  <td className={table.td}>
                    <div>{s.product_name}</div>
                    <div className="text-xs text-dim">{s.plan_name || "Custom"}</div>
                  </td>
                  <td className={table.td}>{s.guild_id ? <Code>{s.guild_id}</Code> : <span className="text-faint">—</span>}</td>
                  <td className={table.td}><StatusBadge status={s.status} /></td>
                  <td className={table.td}><Expires at={s.expires_at} /></td>
                  <td className={cx(table.td, "num text-right")}>
                    {s.price_cents != null ? money(s.price_cents, s.currency || "USD") : <span className="text-faint">—</span>}
                    {s.auto_renew ? <div className="text-xs text-faint">auto-renews</div> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && products.data && (
        <NewSubscription products={products.data.products} plans={products.data.plans} onClose={() => setCreating(false)}
          onCreated={(id) => navigate(`/subscriptions/${id}`)} />
      )}
    </Card>
  );
}

function NewSubscription({ products, plans, onClose, onCreated, initialProduct, initialCustomer }:
  { products: Product[]; plans: Plan[]; onClose: () => void; onCreated: (id: number) => void; initialProduct?: string; initialCustomer?: number }) {
  const toast = useToast();
  const customers = useApi<{ customers: Customer[] }>("/customers");
  const active = products.filter((p) => p.active);
  const [productId, setProductId] = useState(initialProduct || active[0]?.id || products[0]?.id || "");
  const productPlans = useMemo(() => plans.filter((p) => p.product_id === productId && p.active), [plans, productId]);
  const [planId, setPlanId] = useState<string>("");
  const [customerMode, setCustomerMode] = useState<"existing" | "new">(initialCustomer ? "existing" : "new");
  const [customerId, setCustomerId] = useState(initialCustomer ? String(initialCustomer) : "");
  const [cust, setCust] = useState({ name: "", discord_id: "", email: "" });
  const [guildId, setGuildId] = useState("");
  const [status, setStatus] = useState("active");
  const [days, setDays] = useState(30);
  const [price, setPrice] = useState("");
  const [autoRenew, setAutoRenew] = useState(false);
  const [notes, setNotes] = useState("");
  const [pay, setPay] = useState(false);
  const [method, setMethod] = useState("");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Pick the first plan of the product and take its length and price
  useEffect(() => {
    const first = productPlans[0];
    setPlanId(first ? String(first.id) : "");
  }, [productPlans]);
  const plan = productPlans.find((p) => String(p.id) === planId) || null;
  useEffect(() => {
    if (plan) {
      setDays(plan.duration_days);
      setPrice(centsToInput(plan.price_cents));
      setAutoRenew(plan.period === "month" || plan.period === "year");
    }
  }, [plan]);
  useEffect(() => {
    if (customers.data && !customers.data.customers.length && !initialCustomer) setCustomerMode("new");
  }, [customers.data, initialCustomer]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ id: number }>("/subscriptions", {
        product_id: productId,
        plan_id: planId ? Number(planId) : null,
        ...(customerMode === "existing"
          ? { customer_id: customerId ? Number(customerId) : null }
          : cust.name.trim() ? { customer: { name: cust.name, discord_id: cust.discord_id || null, email: cust.email || null } } : {}),
        guild_id: guildId.trim() || null,
        status,
        duration_days: days,
        price: price.trim() || null,
        currency: plan?.currency || "USD",
        auto_renew: autoRenew,
        notes: notes.trim() || null,
        record_payment: pay,
        payment_method: method || null,
        payment_reference: reference || null,
      });
      toast("success", "Subscription created");
      onCreated(res.id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title="New subscription" size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={submit} disabled={!productId}>Create subscription</Button></>}>
      <div className="space-y-5">
        {error && <ErrorBox error={error} />}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Product">
            <Select value={productId} onChange={(e) => setProductId(e.target.value)}>
              {products.map((p) => <option key={p.id} value={p.id}>{p.name}{p.active ? "" : " (off)"}</option>)}
            </Select>
          </Field>
          <Field label="Plan" hint={!productPlans.length ? "This product has no active plans: the subscription is custom." : undefined}>
            <Select value={planId} onChange={(e) => setPlanId(e.target.value)}>
              {productPlans.map((p) => <option key={p.id} value={p.id}>{p.name} · {money(p.price_cents, p.currency)}</option>)}
              <option value="">Custom (no plan)</option>
            </Select>
          </Field>
        </div>

        <div className="rounded-xl border border-line p-4">
          <div className="mb-3 flex items-center gap-2">
            <span className="text-sm font-medium">Customer</span>
            <div className="ml-auto flex rounded-lg border border-line-2 p-0.5 text-xs">
              {(["existing", "new"] as const).map((m) => (
                <button key={m} type="button" onClick={() => setCustomerMode(m)}
                  className={cx("rounded-md px-3 py-1 font-medium transition-colors", customerMode === m ? "bg-white/[0.08] text-fg" : "text-dim hover:text-fg")}>
                  {m === "existing" ? "Existing" : "New"}
                </button>
              ))}
            </div>
          </div>
          <TabPanel value={customerMode} order={["existing", "new"]}>
            {customerMode === "existing" ? (
              <Select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                <option value="">No customer</option>
                {customers.data?.customers.map((c) => <option key={c.id} value={c.id}>{c.name}{c.discord_id ? ` (${c.discord_id})` : ""}</option>)}
              </Select>
            ) : (
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Name"><Input value={cust.name} onChange={(e) => setCust({ ...cust, name: e.target.value })} placeholder="Customer name" /></Field>
                <Field label="Discord user ID"><Input value={cust.discord_id} onChange={(e) => setCust({ ...cust, discord_id: e.target.value })} placeholder="Optional" inputMode="numeric" /></Field>
                <Field label="Email"><Input value={cust.email} onChange={(e) => setCust({ ...cust, email: e.target.value })} placeholder="Optional" type="email" /></Field>
              </div>
            )}
          </TabPanel>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Discord server ID" hint="The server the bot is licensed for. The license API looks it up by this.">
            <Input value={guildId} onChange={(e) => setGuildId(e.target.value)} placeholder="e.g. 1579060612581949602" inputMode="numeric" />
          </Field>
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="active">Active</option>
              <option value="trial">Trial</option>
            </Select>
          </Field>
        </div>

        <Field label="Length" hint="Starts now. 0 days = lifetime.">
          <div className="flex flex-wrap items-center gap-3">
            <DayPicker value={days} onChange={setDays} />
            <div className="flex items-center gap-2">
              <Input type="number" min={0} value={days} onChange={(e) => setDays(Math.max(0, Number(e.target.value) || 0))} className="w-24" />
              <span className="text-xs text-dim">days</span>
            </div>
          </div>
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={`Price (${plan?.currency || "USD"})`} hint="What this customer pays per period. Leave empty for free.">
            <Input value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.00" inputMode="decimal" />
          </Field>
          <div className="pt-6">
            <Toggle checked={autoRenew} onChange={setAutoRenew} label="Auto-renews" description="Counts toward monthly recurring revenue" />
          </div>
        </div>

        <Field label="Notes"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} placeholder="Optional" /></Field>

        <div className="rounded-xl border border-line p-4">
          <Toggle checked={pay} onChange={setPay} label="Record a payment now" description={price ? `Adds a payment of ${price} ${plan?.currency || "USD"}` : "Set a price first"} disabled={!price} />
          {pay && (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="Method"><Input value={method} onChange={(e) => setMethod(e.target.value)} placeholder="PayPal, Stripe, crypto…" /></Field>
              <Field label="Reference"><Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Transaction ID" /></Field>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export { NewSubscription };
