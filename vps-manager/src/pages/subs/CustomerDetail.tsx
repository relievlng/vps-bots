import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ArrowLeft, CreditCard, Pencil, Plus, Receipt, Trash2 } from "lucide-react";
import { del, useApi } from "../../lib/api";
import { date, money } from "../../lib/format";
import { useCan } from "../../lib/session";
import { useConfirm, useToast } from "../../components/feedback";
import { Avatar, Button, Card, Code, Empty, ErrorBox, Loading, PageHeader, cx, table } from "../../components/ui";
import { errText, Expires, Fact, Rise, StatusBadge, useProducts, type Customer, type Payment, type SubRow } from "./shared";
import { CustomerModal } from "./CustomersTab";
import { NewSubscription } from "./SubsTab";

export function CustomerDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const canEdit = useCan("admin");
  const isOwner = useCan("owner");
  const { data, error, loading, reload } = useApi<{ customer: Customer; subscriptions: SubRow[]; payments: Payment[] }>(`/customers/${id}`);
  const products = useProducts();
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);

  if (loading && !data) return <Loading />;
  if (error) return <div><BackLink /><ErrorBox error={error} onRetry={reload} /></div>;
  if (!data) return null;
  const c = data.customer;

  // Totals per currency
  const totals = new Map<string, number>();
  for (const p of data.payments) totals.set(p.currency, (totals.get(p.currency) || 0) + p.amount_cents);
  const paid = [...totals.entries()].map(([cur, cents]) => money(cents, cur)).join(" + ") || money(0);
  const active = data.subscriptions.filter((s) => s.status === "active" || s.status === "trial" || s.status === "past_due").length;

  const remove = async () => {
    if (!(await confirm({ title: `Delete ${c.name}?`, body: "Their subscriptions and payments stay, without a customer attached.", confirmLabel: "Delete customer", danger: true, typeToConfirm: "delete" }))) return;
    try {
      await del(`/customers/${c.id}`);
      toast("success", "Customer deleted");
      navigate("/subscriptions?tab=customers");
    } catch (e) {
      toast("error", errText(e));
    }
  };

  // The header and the three cards rise in one after the other when the page has loaded. They stay mounted when the
  // data reloads after an edit, so that doesn't replay it; the dialogs sit outside them.
  return (
    <div>
      <div className="rise-in">
        <BackLink />
        <PageHeader
          icon={<Avatar name={c.name} size={44} />}
          title={c.name}
          subtitle={<>Customer since {date(c.created_at)} · {active} active · paid {paid}</>}
          actions={canEdit && <>
            <Button variant="primary" icon={Plus} onClick={() => setAdding(true)} disabled={!products.data?.products.length}>New subscription</Button>
            <Button icon={Pencil} onClick={() => setEditing(true)}>Edit</Button>
            {isOwner && <Button variant="ghost" icon={Trash2} onClick={remove} aria-label="Delete customer" />}
          </>}
        />
      </div>

      <div className="space-y-6">
        <Rise i={1}>
          <Card>
            <div className="grid gap-5 sm:grid-cols-3">
              <Fact label="Discord user ID">{c.discord_id ? <Code>{c.discord_id}</Code> : <span className="text-faint">—</span>}</Fact>
              <Fact label="Email">{c.email ? <a className="transition-colors hover:text-accent-2" href={`mailto:${c.email}`}>{c.email}</a> : <span className="text-faint">—</span>}</Fact>
              <Fact label="Total paid"><span className="num font-medium">{paid}</span></Fact>
              {c.notes && <div className="sm:col-span-3"><Fact label="Notes"><p className="whitespace-pre-wrap text-dim">{c.notes}</p></Fact></div>}
            </div>
          </Card>
        </Rise>

        <Rise i={2}>
          <Card title="Subscriptions" icon={CreditCard} padded={false}>
            {data.subscriptions.length ? (
              <div className={table.wrap}>
                <table className={table.table}>
                  <thead>
                    <tr>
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
                        <td className={table.td}><div>{s.product_name}</div><div className="text-xs text-dim">{s.plan_name || "Custom"} · #{s.id}</div></td>
                        <td className={table.td}>{s.guild_id ? <Code>{s.guild_id}</Code> : <span className="text-faint">—</span>}</td>
                        <td className={table.td}><StatusBadge status={s.status} /></td>
                        <td className={table.td}><Expires at={s.expires_at} /></td>
                        <td className={cx(table.td, "num text-right")}>{s.price_cents != null ? money(s.price_cents, s.currency || "USD") : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty icon={CreditCard} title="No subscriptions" />}
          </Card>
        </Rise>

        <Rise i={3}>
          <Card title="Payments" icon={Receipt} padded={false}>
            {data.payments.length ? (
              <div className={table.wrap}>
                <table className={table.table}>
                  <thead>
                    <tr>
                      <th className={table.th}>Date</th>
                      <th className={table.th}>For</th>
                      <th className={table.th}>Method</th>
                      <th className={table.th}>Reference</th>
                      <th className={cx(table.th, "text-right")}>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.payments.map((p) => (
                      <tr key={p.id} className={table.tr}>
                        <td className={table.td}>{date(p.paid_at)}</td>
                        <td className={table.td}>{p.subscription_id ? <Link className="transition-colors hover:text-accent-2" to={`/subscriptions/${p.subscription_id}`}>Subscription #{p.subscription_id}</Link> : <span className="text-faint">—</span>}</td>
                        <td className={cx(table.td, "text-dim")}>{p.method || "—"}</td>
                        <td className={cx(table.td, "text-dim")}>{p.reference || "—"}</td>
                        <td className={cx(table.td, "num text-right font-medium")}>{money(p.amount_cents, p.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty icon={Receipt} title="No payments" />}
          </Card>
        </Rise>
      </div>

      {editing && <CustomerModal customer={c} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); }} />}
      {adding && products.data && (
        <NewSubscription products={products.data.products} plans={products.data.plans} initialCustomer={c.id}
          onClose={() => setAdding(false)} onCreated={(sid) => navigate(`/subscriptions/${sid}`)} />
      )}
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/subscriptions?tab=customers" className="mb-4 inline-flex items-center gap-1.5 text-[13px] text-dim transition-colors hover:text-fg">
      <ArrowLeft className="size-4" />Customers
    </Link>
  );
}
