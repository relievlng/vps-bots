import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { Ban, KeyRound, Plus } from "lucide-react";
import { post, useApi } from "../../lib/api";
import { ago, date } from "../../lib/format";
import { useCan } from "../../lib/session";
import { useConfirm, useToast } from "../../components/feedback";
import { Button, Card, Code, CopyButton, Empty, ErrorBox, Field, IconButton, Input, Loading, Modal, Select, cx, table } from "../../components/ui";
import { DayPicker, errText, lengthText, StatusBadge, useProducts, type LicenseKey, type Plan, type Product } from "./shared";

export function KeysTab() {
  const canEdit = useCan("admin");
  const toast = useToast();
  const confirm = useConfirm();
  const [product, setProduct] = useState("");
  const [status, setStatus] = useState("unused");
  const [generating, setGenerating] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const params = new URLSearchParams();
  if (product) params.set("product", product);
  params.set("status", status);
  const { data, error, loading, reload } = useApi<{ keys: LicenseKey[] }>(`/keys?${params}`);
  const products = useProducts();

  const revoke = async (k: LicenseKey) => {
    if (!(await confirm({ title: "Revoke this key?", body: <>Nobody will be able to redeem <Code>{k.code}</Code>.</>, confirmLabel: "Revoke key", danger: true }))) return;
    try {
      await post(`/keys/${encodeURIComponent(k.code)}/revoke`);
      toast("success", "Key revoked");
      reload();
    } catch (e) {
      toast("error", errText(e));
    }
  };

  return (
    <Card padded={false}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <Select value={product} onChange={(e) => setProduct(e.target.value)} className="w-auto min-w-40">
          <option value="">All products</option>
          {products.data?.products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-auto min-w-36">
          <option value="unused">Unused</option>
          <option value="redeemed">Redeemed</option>
          <option value="revoked">Revoked</option>
          <option value="all">All</option>
        </Select>
        <div className="flex-1" />
        {canEdit && <Button variant="primary" icon={Plus} onClick={() => setGenerating(true)} disabled={!products.data?.products.length}>Generate keys</Button>}
      </div>
      {error ? <ErrorBox error={error} onRetry={reload} className="m-4" /> : loading && !data ? <Loading /> : !data?.keys.length ? (
        <Empty icon={KeyRound} title={status === "unused" ? "No unused keys" : "No keys here"}>
          Generate keys to sell or give away. Your bot redeems them through the license API (see the API keys tab).
        </Empty>
      ) : (
        <div className={table.wrap}>
          <table className={table.table}>
            <thead>
              <tr>
                <th className={table.th}>Key</th>
                <th className={table.th}>Product · plan</th>
                <th className={table.th}>Length</th>
                <th className={table.th}>Status</th>
                <th className={table.th}>Note</th>
                <th className={table.th}>Redeemed</th>
                <th className={table.th} />
              </tr>
            </thead>
            <tbody>
              {data.keys.map((k) => (
                <tr key={k.code} className={table.tr}>
                  <td className={table.td}>
                    <div className="flex items-center gap-1">
                      <span className="font-mono text-[13px]">{k.code}</span>
                      <CopyButton text={k.code} label="" />
                    </div>
                    <div className="text-xs text-faint">made {ago(k.created_at)}{k.created_by ? ` by ${k.created_by}` : ""}</div>
                  </td>
                  <td className={table.td}>
                    <div>{k.product_name}</div>
                    <div className="text-xs text-dim">{k.plan_name || "No plan"}</div>
                  </td>
                  <td className={table.td}>{lengthText(k.duration_days)}</td>
                  <td className={table.td}><StatusBadge status={k.status} /></td>
                  <td className={cx(table.td, "max-w-48 truncate text-dim")} title={k.note || ""}>{k.note || <span className="text-faint">—</span>}</td>
                  <td className={table.td}>
                    {k.redeemed_at ? (
                      <div className="leading-tight">
                        <div>{date(k.redeemed_at)}</div>
                        <div className="text-xs text-faint">
                          {k.redeemed_guild ? `server ${k.redeemed_guild}` : "no server"}
                          {k.subscription_id && <> · <Link className="text-accent-2 hover:underline" to={`/subscriptions/${k.subscription_id}`}>#{k.subscription_id}</Link></>}
                        </div>
                      </div>
                    ) : <span className="text-faint">—</span>}
                  </td>
                  <td className={cx(table.td, "text-right")}>
                    {canEdit && k.status === "unused" && <IconButton icon={Ban} label="Revoke key" onClick={() => revoke(k)} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {generating && products.data && (
        <GenerateKeys products={products.data.products} plans={products.data.plans} defaultProduct={product}
          onClose={() => setGenerating(false)} onDone={(c) => { setGenerating(false); setCodes(c); setStatus("unused"); reload(); }} />
      )}
      {codes && <KeysResult codes={codes} onClose={() => setCodes(null)} />}
    </Card>
  );
}

function GenerateKeys({ products, plans, defaultProduct, onClose, onDone }:
  { products: Product[]; plans: Plan[]; defaultProduct: string; onClose: () => void; onDone: (codes: string[]) => void }) {
  const [productId, setProductId] = useState(defaultProduct || products.find((p) => p.active)?.id || products[0]?.id || "");
  const productPlans = useMemo(() => plans.filter((p) => p.product_id === productId && p.active), [plans, productId]);
  const [planId, setPlanId] = useState("");
  const [days, setDays] = useState(30);
  const [count, setCount] = useState(1);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setPlanId(productPlans[0] ? String(productPlans[0].id) : ""), [productPlans]);
  useEffect(() => {
    const plan = productPlans.find((p) => String(p.id) === planId);
    if (plan) setDays(plan.duration_days);
  }, [planId, productPlans]);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ codes: string[] }>("/keys", { product_id: productId, plan_id: planId ? Number(planId) : null, duration_days: days, count, note: note || null });
      onDone(res.codes);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title="Generate license keys"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={submit} disabled={!productId}>Generate {count > 1 ? `${count} keys` : "key"}</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Product">
            <Select value={productId} onChange={(e) => setProductId(e.target.value)}>
              {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </Field>
          <Field label="Plan">
            <Select value={planId} onChange={(e) => setPlanId(e.target.value)}>
              {productPlans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              <option value="">No plan</option>
            </Select>
          </Field>
        </div>
        <Field label="Length each key gives" hint="Added on top of a running subscription of the same plan when redeemed.">
          <div className="flex flex-wrap items-center gap-3">
            <DayPicker value={days} onChange={setDays} />
            <div className="flex items-center gap-2">
              <Input type="number" min={0} value={days} onChange={(e) => setDays(Math.max(0, Number(e.target.value) || 0))} className="w-24" />
              <span className="text-xs text-dim">days</span>
            </div>
          </div>
        </Field>
        <div className="grid gap-4 sm:grid-cols-[8rem_1fr]">
          <Field label="How many"><Input type="number" min={1} max={100} value={count} onChange={(e) => setCount(Math.min(100, Math.max(1, Number(e.target.value) || 1)))} /></Field>
          <Field label="Note" hint="Who it's for, the order number…"><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" /></Field>
        </div>
      </div>
    </Modal>
  );
}

export function KeysResult({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} title={codes.length === 1 ? "Your new key" : `${codes.length} new keys`}
      footer={<><CopyButton text={codes.join("\n")} label="Copy all" size="md" /><Button variant="primary" onClick={onClose}>Done</Button></>}>
      <p className="mb-3 text-sm text-dim">They're saved, and listed under unused keys until someone redeems them.</p>
      <pre className="max-h-80 overflow-auto rounded-lg border border-line bg-bg p-3 font-mono text-[13px] leading-6">{codes.join("\n")}</pre>
    </Modal>
  );
}
