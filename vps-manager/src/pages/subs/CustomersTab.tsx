import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Search, UserPlus, Users } from "lucide-react";
import { patch, post, useApi } from "../../lib/api";
import { date, money } from "../../lib/format";
import { useCan } from "../../lib/session";
import { useToast } from "../../components/feedback";
import { Badge, Button, Card, Code, Empty, ErrorBox, Field, Input, Loading, Modal, Textarea, cx, table } from "../../components/ui";
import { errText, type Customer } from "./shared";

export function CustomersTab() {
  const navigate = useNavigate();
  const canEdit = useCan("admin");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  const { data, error, loading, reload } = useApi<{ customers: Customer[] }>(`/customers${query ? `?q=${encodeURIComponent(query)}` : ""}`);

  return (
    <Card padded={false}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, email or exact Discord ID…" className="pl-9" />
        </div>
        {canEdit && <Button variant="primary" icon={UserPlus} onClick={() => setAdding(true)}>Add customer</Button>}
      </div>
      {error ? <ErrorBox error={error} onRetry={reload} className="m-4" /> : loading && !data ? <Loading /> : !data?.customers.length ? (
        <Empty icon={Users} title={query ? "No customers match" : "No customers yet"}>
          Customers are added here, when creating a subscription, or automatically when someone redeems a key through your bot.
        </Empty>
      ) : (
        <div className={table.wrap}>
          <table className={table.table}>
            <thead>
              <tr>
                <th className={table.th}>Name</th>
                <th className={table.th}>Discord</th>
                <th className={table.th}>Email</th>
                <th className={table.th}>Active</th>
                <th className={cx(table.th, "text-right")}>Paid</th>
                <th className={table.th}>Added</th>
              </tr>
            </thead>
            <tbody>
              {data.customers.map((c) => (
                <tr key={c.id} className={cx(table.tr, "cursor-pointer")} onClick={() => navigate(`/customers/${c.id}`)}>
                  <td className={cx(table.td, "font-medium")}>{c.name}</td>
                  <td className={table.td}>{c.discord_id ? <Code>{c.discord_id}</Code> : <span className="text-faint">—</span>}</td>
                  <td className={cx(table.td, "text-dim")}>{c.email || <span className="text-faint">—</span>}</td>
                  <td className={table.td}>{c.active_subs ? <Badge tone="ok">{c.active_subs} active</Badge> : <span className="text-faint">none</span>}</td>
                  <td className={cx(table.td, "num text-right")}>{money(c.paid_cents ?? 0)}</td>
                  <td className={cx(table.td, "text-dim")}>{date(c.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {adding && <CustomerModal onClose={() => setAdding(false)} onSaved={(id) => navigate(`/customers/${id}`)} />}
    </Card>
  );
}

/** Add (no customer) or edit (customer) a customer. */
export function CustomerModal({ customer, onClose, onSaved }: { customer?: Customer; onClose: () => void; onSaved: (id: number) => void }) {
  const toast = useToast();
  const [f, setF] = useState({
    name: customer?.name || "", email: customer?.email || "", discord_id: customer?.discord_id || "", notes: customer?.notes || "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = { name: f.name, email: f.email || null, discord_id: f.discord_id || null, notes: f.notes || null };
      if (customer) {
        await patch(`/customers/${customer.id}`, body);
        toast("success", "Customer saved");
        onSaved(customer.id);
      } else {
        const res = await post<{ id: number }>("/customers", body);
        toast("success", "Customer added");
        onSaved(res.id);
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={customer ? "Edit customer" : "Add customer"}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={save} disabled={!f.name.trim()}>Save</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        <Field label="Name"><Input autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Discord user ID" hint="Matches keys they redeem in Discord"><Input value={f.discord_id} onChange={(e) => setF({ ...f, discord_id: e.target.value })} inputMode="numeric" /></Field>
          <Field label="Email"><Input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
        </div>
        <Field label="Notes"><Textarea value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} rows={3} /></Field>
      </div>
    </Modal>
  );
}
