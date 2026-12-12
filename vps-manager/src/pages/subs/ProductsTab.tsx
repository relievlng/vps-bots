import { useState } from "react";
import { Check, Package, PackagePlus, Pencil, Plus, Trash2 } from "lucide-react";
import { del, patch, post } from "../../lib/api";
import { money, plural } from "../../lib/format";
import { useCan, useOverview } from "../../lib/session";
import { useConfirm, useToast } from "../../components/feedback";
import { Badge, Button, Card, Code, Empty, ErrorBox, Field, IconButton, Input, Loading, Modal, Select, Textarea, Toggle } from "../../components/ui";
import { centsToInput, errText, lengthText, parseFeatures, PERIOD_LABEL, Rise, useProducts, type Plan, type Product } from "./shared";

export function ProductsTab() {
  const { data, error, loading, reload } = useProducts();
  const canEdit = useCan("admin");
  const isOwner = useCan("owner");
  const toast = useToast();
  const confirm = useConfirm();
  const [productModal, setProductModal] = useState<Product | "new" | null>(null);
  const [planModal, setPlanModal] = useState<{ product: Product; plan?: Plan } | null>(null);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!data) return null;

  const removeProduct = async (p: Product) => {
    if (!(await confirm({ title: `Delete ${p.name}?`, body: "Its plans, unused keys and API keys are deleted too. Products with subscriptions can't be deleted; turn them off instead.", confirmLabel: "Delete product", danger: true, typeToConfirm: p.id }))) return;
    try {
      await del(`/products/${p.id}`);
      toast("success", `${p.name} deleted`);
      reload();
    } catch (e) {
      toast("error", errText(e));
    }
  };
  const removePlan = async (plan: Plan) => {
    if (!(await confirm({ title: `Delete the ${plan.name} plan?`, body: "Plans used by subscriptions can't be deleted; turn them off instead.", confirmLabel: "Delete plan", danger: true }))) return;
    try {
      await del(`/plans/${plan.id}`);
      toast("success", "Plan deleted");
      reload();
    } catch (e) {
      toast("error", errText(e));
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="flex-1 text-sm text-dim">Each product is a bot you sell. Its plans set the price and length; keys and the license API use them.</p>
        {canEdit && <Button variant="primary" icon={PackagePlus} onClick={() => setProductModal("new")}>New product</Button>}
      </div>
      {!data.products.length && (
        <Card><Empty icon={Package} title="No products yet">Create one per bot you sell, e.g. <Code>server-manager</Code>.</Empty></Card>
      )}
      {data.products.map((p, i) => {
        const plans = data.plans.filter((x) => x.product_id === p.id);
        return (
          <Rise key={p.id} i={Math.min(i, 8)}>
            <Card padded={false}
              title={<span className="flex items-center gap-2">{p.name}{!p.active && <Badge>Off</Badge>}</span>}
              subtitle={<span><Code>{p.id}</Code> · keys look like <Code>{p.key_prefix}-XXXX-XXXX-XXXX</Code> · {plural(p.active_subs ?? 0, "active subscription")}</span>}
              actions={canEdit && <>
                <IconButton icon={Pencil} label="Edit product" onClick={() => setProductModal(p)} />
                {isOwner && <IconButton icon={Trash2} label="Delete product" onClick={() => removeProduct(p)} />}
              </>}>
              {p.description && <p className="border-b border-line px-5 py-3 text-sm text-dim">{p.description}</p>}
              <div className="grid gap-3 p-5 sm:grid-cols-2 xl:grid-cols-3">
                {plans.map((plan) => {
                  const features = parseFeatures(plan.features);
                  return (
                    <div key={plan.id} className={`rounded-xl border p-4 ${plan.active ? "border-line bg-white/[0.03]" : "border-dashed border-line opacity-60"}`}>
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 font-medium">{plan.name}{!plan.active && <Badge>Off</Badge>}</div>
                          <div className="mt-1">
                            <span className="num text-xl font-semibold">{money(plan.price_cents, plan.currency)}</span>
                            <span className="ml-1 text-sm text-dim">{plan.period === "custom" ? `/ ${lengthText(plan.duration_days)}` : PERIOD_LABEL[plan.period]}</span>
                          </div>
                        </div>
                        {canEdit && (
                          <div className="-mr-2 -mt-1 flex">
                            <IconButton icon={Pencil} label="Edit plan" onClick={() => setPlanModal({ product: p, plan })} />
                            <IconButton icon={Trash2} label="Delete plan" onClick={() => removePlan(plan)} />
                          </div>
                        )}
                      </div>
                      {features.length > 0 && (
                        <ul className="mt-3 space-y-1.5">
                          {features.map((f) => <li key={f} className="flex items-start gap-2 text-sm text-dim"><Check className="mt-0.5 size-3.5 shrink-0 text-ok" />{f}</li>)}
                        </ul>
                      )}
                    </div>
                  );
                })}
                {canEdit && (
                  <button onClick={() => setPlanModal({ product: p })}
                    className="flex min-h-28 flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-line-2 text-sm text-dim transition-colors hover:border-white/20 hover:bg-white/[0.03] hover:text-fg">
                    <Plus className="size-4" />Add plan
                  </button>
                )}
                {!canEdit && !plans.length && <p className="text-sm text-faint">No plans yet.</p>}
              </div>
            </Card>
          </Rise>
        );
      })}
      {productModal && <ProductModal product={productModal === "new" ? undefined : productModal} onClose={() => setProductModal(null)} onSaved={() => { setProductModal(null); reload(); }} />}
      {planModal && <PlanModal product={planModal.product} plan={planModal.plan} onClose={() => setPlanModal(null)} onSaved={() => { setPlanModal(null); reload(); }} />}
    </div>
  );
}

function ProductModal({ product, onClose, onSaved }: { product?: Product; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const bots = useOverview().data?.bots || [];
  const [f, setF] = useState({
    id: product?.id || "", name: product?.name || "", description: product?.description || "",
    bot_id: product?.bot_id || "", key_prefix: product?.key_prefix || "", active: product ? !!product.active : true,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pickBot = (id: string) => {
    const b = bots.find((x) => x.id === id);
    setF((cur) => ({
      ...cur, bot_id: id,
      ...(!product && b ? {
        id: cur.id || b.id,
        name: cur.name || b.name,
        key_prefix: cur.key_prefix || b.id.replace(/[^a-z0-9]/g, "").slice(0, 6).toUpperCase(),
      } : {}),
    }));
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (product) {
        await patch(`/products/${product.id}`, { name: f.name, description: f.description || null, bot_id: f.bot_id || null, key_prefix: f.key_prefix, active: f.active });
      } else {
        await post("/products", { id: f.id, name: f.name, description: f.description || null, bot_id: f.bot_id || null, key_prefix: f.key_prefix || null });
      }
      toast("success", product ? "Product saved" : "Product created");
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={product ? `Edit ${product.name}` : "New product"}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={save} disabled={!f.name.trim() || (!product && !f.id.trim())}>Save</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        <Field label="Bot on the VPS" hint="Optional: links the product to one of your bots">
          <Select value={f.bot_id} onChange={(e) => pickBot(e.target.value)}>
            <option value="">None</option>
            {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Server Manager" /></Field>
          <Field label="ID" hint={product ? "Can't be changed" : "Lowercase letters, numbers and -"}>
            <Input value={f.id} disabled={!!product} onChange={(e) => setF({ ...f, id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "") })} placeholder="server-manager" />
          </Field>
        </div>
        <Field label="Key prefix" hint={`Keys look like ${(f.key_prefix || "KEY").toUpperCase()}-XXXX-XXXX-XXXX (2–10 letters or numbers)`}>
          <Input value={f.key_prefix} onChange={(e) => setF({ ...f, key_prefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10) })} placeholder="SRVMGR" />
        </Field>
        <Field label="Description"><Textarea value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} rows={2} /></Field>
        {product && <Toggle checked={f.active} onChange={(v) => setF({ ...f, active: v })} label="On sale" description="Turned off, it can't get new subscriptions from the panel. Existing ones keep working." />}
      </div>
    </Modal>
  );
}

function PlanModal({ product, plan, onClose, onSaved }: { product: Product; plan?: Plan; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({
    name: plan?.name || "", price: centsToInput(plan?.price_cents ?? null), currency: plan?.currency || "USD",
    period: plan?.period || "month", duration_days: plan?.duration_days ?? 30,
    features: parseFeatures(plan?.features ?? null).join("\n"), active: plan ? !!plan.active : true,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    const body = { product_id: product.id, name: f.name, price: f.price || "0", currency: f.currency, period: f.period, duration_days: f.duration_days, features: f.features, active: f.active };
    try {
      if (plan) await patch(`/plans/${plan.id}`, body);
      else await post("/plans", body);
      toast("success", plan ? "Plan saved" : "Plan added");
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={plan ? `Edit ${plan.name}` : `New plan for ${product.name}`}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={save} disabled={!f.name.trim()}>Save</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        <Field label="Name"><Input autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Pro" /></Field>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Price"><Input value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} inputMode="decimal" placeholder="9.99" /></Field>
          <Field label="Currency"><Input value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase().slice(0, 3) })} placeholder="USD" /></Field>
          <Field label="Billing">
            <Select value={f.period} onChange={(e) => setF({ ...f, period: e.target.value as Plan["period"] })}>
              <option value="month">Monthly (30 days)</option>
              <option value="year">Yearly (365 days)</option>
              <option value="lifetime">Lifetime</option>
              <option value="custom">Custom length</option>
            </Select>
          </Field>
        </div>
        {f.period === "custom" && (
          <Field label="Length in days"><Input type="number" min={1} value={f.duration_days} onChange={(e) => setF({ ...f, duration_days: Math.max(1, Number(e.target.value) || 1) })} className="w-32" /></Field>
        )}
        <Field label="Features" hint="One per line. Bots get this list from the license API, so they can unlock features by name.">
          <Textarea value={f.features} onChange={(e) => setF({ ...f, features: e.target.value })} rows={5} placeholder={"tickets\nweb_verify\nalt_detection"} className="font-mono text-[13px]" />
        </Field>
        <Toggle checked={f.active} onChange={(v) => setF({ ...f, active: v })} label="Available" description="Turned off, it can't be picked for new subscriptions or keys." />
      </div>
    </Modal>
  );
}
