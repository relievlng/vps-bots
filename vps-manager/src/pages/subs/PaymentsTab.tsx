import { useState } from "react";
import { Link } from "react-router";
import { Plus, Receipt, Trash2 } from "lucide-react";
import { del, post, useApi } from "../../lib/api";
import { date, money } from "../../lib/format";
import { useCan } from "../../lib/session";
import { useConfirm, useToast } from "../../components/feedback";
import { Button, Card, Empty, ErrorBox, Field, IconButton, Input, Loading, Modal, Select, Textarea, cx, table } from "../../components/ui";
import { errText, useProducts, type Customer, type Payment } from "./shared";

export function PaymentsTab() {
  const canEdit = useCan("admin");
  const isOwner = useCan("owner");
  const toast = useToast();
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);
  const { data, error, loading, reload } = useApi<{ payments: Payment[] }>("/payments");

  const remove = async (p: Payment) => {
    if (!(await confirm({ title: "Delete this payment?", body: `${money(p.amount_cents, p.currency)} on ${date(p.paid_at)}. Revenue totals change.`, confirmLabel: "Delete", danger: true }))) return;
    try {
      await del(`/payments/${p.id}`);
      toast("success", "Payment deleted");
      reload();
    } catch (e) {
      toast("error", errText(e));
    }
  };

  return (
    <Card padded={false}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <p className="flex-1 text-sm text-dim">Payments you record here feed the revenue numbers. Nothing is charged from the panel.</p>
        {canEdit && <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>Record payment</Button>}
      </div>
      {error ? <ErrorBox error={error} onRetry={reload} className="m-4" /> : loading && !data ? <Loading /> : !data?.payments.length ? (
        <Empty icon={Receipt} title="No payments recorded" />
      ) : (
        <div className={table.wrap}>
          <table className={table.table}>
            <thead>
              <tr>
                <th className={table.th}>Date</th>
                <th className={table.th}>Customer</th>
                <th className={table.th}>Product</th>
                <th className={cx(table.th, "text-right")}>Amount</th>
                <th className={table.th}>Method</th>
                <th className={table.th}>Reference</th>
                <th className={table.th} />
              </tr>
            </thead>
            <tbody>
              {data.payments.map((p) => (
                <tr key={p.id} className={table.tr}>
                  <td className={table.td}>{date(p.paid_at)}</td>
                  <td className={table.td}>
                    {p.customer_id ? <Link to={`/customers/${p.customer_id}`} className="transition-colors hover:text-accent-2">{p.customer_name || `#${p.customer_id}`}</Link> : <span className="text-faint">—</span>}
                    {p.subscription_id && <div className="text-xs"><Link to={`/subscriptions/${p.subscription_id}`} className="text-faint transition-colors hover:text-accent-2">subscription #{p.subscription_id}</Link></div>}
                  </td>
                  <td className={cx(table.td, "text-dim")}>{p.product_name || p.product_id || "—"}</td>
                  <td className={cx(table.td, "num text-right font-medium")}>{money(p.amount_cents, p.currency)}</td>
                  <td className={cx(table.td, "text-dim")}>{p.method || "—"}</td>
                  <td className={cx(table.td, "max-w-48 truncate text-dim")} title={p.reference || ""}>{p.reference || "—"}</td>
                  <td className={cx(table.td, "text-right")}>{isOwner && <IconButton icon={Trash2} label="Delete payment" onClick={() => remove(p)} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {adding && <PaymentModal onClose={() => setAdding(false)} onSaved={() => { setAdding(false); reload(); }} />}
    </Card>
  );
}

/** Record a payment, optionally tied to a subscription / customer. */
export function PaymentModal({ subscriptionId, customerId, productId, currency, onClose, onSaved }:
  { subscriptionId?: number; customerId?: number | null; productId?: string; currency?: string | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const products = useProducts();
  const customers = useApi<{ customers: Customer[] }>(subscriptionId ? null : "/customers");
  const today = new Date().toISOString().slice(0, 10);
  const [f, setF] = useState({
    amount: "", currency: currency || "USD", method: "", reference: "", note: "", paid: today,
    customer_id: customerId ? String(customerId) : "", product_id: productId || "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      // Today: let the server stamp the time. Another day: noon local time that day.
      const paidAt = f.paid === today ? undefined : new Date(`${f.paid}T12:00:00`).getTime();
      await post("/payments", {
        subscription_id: subscriptionId ?? null,
        customer_id: f.customer_id ? Number(f.customer_id) : null,
        product_id: f.product_id || null,
        amount: f.amount, currency: f.currency, method: f.method || null, reference: f.reference || null, note: f.note || null,
        paid_at: paidAt,
      });
      toast("success", "Payment recorded");
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={subscriptionId ? `Record a payment for #${subscriptionId}` : "Record payment"}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={save} disabled={!f.amount}>Save payment</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Amount"><Input autoFocus value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} inputMode="decimal" placeholder="9.99" /></Field>
          <Field label="Currency"><Input value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase().slice(0, 3) })} /></Field>
          <Field label="Date"><Input type="date" value={f.paid} max={today} onChange={(e) => setF({ ...f, paid: e.target.value })} /></Field>
        </div>
        {!subscriptionId && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Customer">
              <Select value={f.customer_id} onChange={(e) => setF({ ...f, customer_id: e.target.value })}>
                <option value="">None</option>
                {customers.data?.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
            <Field label="Product">
              <Select value={f.product_id} onChange={(e) => setF({ ...f, product_id: e.target.value })}>
                <option value="">None</option>
                {products.data?.products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </Field>
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Method"><Input value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} placeholder="PayPal, Stripe, crypto…" /></Field>
          <Field label="Reference"><Input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} placeholder="Transaction ID" /></Field>
        </div>
        <Field label="Note"><Textarea value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} rows={2} /></Field>
      </div>
    </Modal>
  );
}
