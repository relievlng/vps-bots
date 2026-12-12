import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ArrowLeft, Ban, CalendarPlus, CircleSlash, KeyRound, Pencil, Receipt, Trash2 } from "lucide-react";
import { del, patch, post, useApi } from "../../lib/api";
import { ago, date, dateTime, money } from "../../lib/format";
import { useCan } from "../../lib/session";
import { useConfirm, useToast } from "../../components/feedback";
import { Button, Card, Code, Empty, ErrorBox, Field, Input, Loading, Modal, PageHeader, Select, Textarea, Toggle, cx, table } from "../../components/ui";
import { centsToInput, DayPicker, errText, Expires, Fact, lengthText, Rise, StatusBadge, useProducts, type LicenseKey, type Payment, type SubRow } from "./shared";
import { PaymentModal } from "./PaymentsTab";

interface SubEvent { id: number; subscription_id: number; at: number; actor: string | null; action: string; detail: string | null }

const EVENT_LABEL: Record<string, string> = {
  created: "Created", extended: "Extended", "made lifetime": "Made lifetime", cancelled: "Cancelled (runs until it ends)", revoked: "Revoked",
  expired: "Expired", payment: "Payment recorded", edited: "Edited", "created with key": "Created with a key", "extended with key": "Extended with a key",
};

function describeDetail(action: string, raw: string | null): string {
  if (!raw || action === "edited") return "";
  try {
    const d = JSON.parse(raw);
    if (typeof d !== "object" || !d) return String(d);
    const parts: string[] = [];
    if (d.plan) parts.push(d.plan);
    if (d.days != null) parts.push(lengthText(d.days));
    if (d.code) parts.push(d.code);
    if (d.amount) parts.push(money(d.amount, d.currency || "USD"));
    if (d.payment) parts.push(`paid ${money(d.payment)}`);
    if (d.expires_at) parts.push(`until ${date(d.expires_at)}`);
    return parts.join(" · ");
  } catch {
    return raw;
  }
}

export function SubscriptionDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const canEdit = useCan("admin");
  const isOwner = useCan("owner");
  const { data, error, loading, reload } = useApi<{ subscription: SubRow; events: SubEvent[]; payments: Payment[]; keys: LicenseKey[] }>(`/subscriptions/${id}`);
  const [modal, setModal] = useState<"extend" | "edit" | "payment" | null>(null);

  if (loading && !data) return <Loading />;
  if (error) return <div><BackLink /><ErrorBox error={error} onRetry={reload} /></div>;
  if (!data) return null;
  const s = data.subscription;
  const done = () => { setModal(null); reload(); };

  const cancel = async (immediately: boolean) => {
    const ok = await confirm(immediately
      ? { title: "Revoke now?", body: "Access ends immediately and the license API reports it as inactive.", confirmLabel: "Revoke now", danger: true }
      : { title: "Cancel at the end of the period?", body: s.expires_at ? `It keeps working until ${dateTime(s.expires_at)} and won't renew.` : "This is a lifetime subscription, so cancelling ends access now.", confirmLabel: "Cancel subscription" });
    if (!ok) return;
    try {
      await post(`/subscriptions/${s.id}/cancel`, immediately ? { immediately: true } : {});
      toast("success", immediately ? "Subscription revoked" : "Subscription cancelled");
      reload();
    } catch (e) {
      toast("error", errText(e));
    }
  };
  const remove = async () => {
    if (!(await confirm({ title: `Delete subscription #${s.id}?`, body: "Its history goes too. Payments stay (without the link). Usually cancelling is better.", confirmLabel: "Delete", danger: true, typeToConfirm: "delete" }))) return;
    try {
      await del(`/subscriptions/${s.id}`);
      toast("success", "Subscription deleted");
      navigate("/subscriptions?tab=subscriptions");
    } catch (e) {
      toast("error", errText(e));
    }
  };

  const ended = s.status === "expired" || (s.status === "cancelled" && !s.is_active);
  // The API refuses to extend a running lifetime subscription
  const lifetime = s.expires_at == null && s.status !== "cancelled";
  // The page's three parts rise in one after the other when it has loaded. They stay mounted when the data reloads
  // after a change, so that doesn't replay it; the dialogs sit outside them.
  return (
    <div>
      <div className="rise-in">
        <BackLink />
        <PageHeader
          title={
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className="min-w-0">{s.product_name}{s.plan_name ? ` · ${s.plan_name}` : ""}</span>
              <span className="inline-flex tracking-normal"><StatusBadge status={s.status} /></span>
            </span>
          }
          subtitle={<>
            Subscription #{s.id}{s.customer_name ? <> for <Link className="text-fg transition-colors hover:text-accent-2" to={`/customers/${s.customer_id}`}>{s.customer_name}</Link></> : ""} · created {ago(s.created_at)}
          </>}
          actions={canEdit && <>
            {!lifetime && <Button variant="primary" icon={CalendarPlus} onClick={() => setModal("extend")}>{ended ? "Renew" : "Extend"}</Button>}
            <Button icon={Pencil} onClick={() => setModal("edit")}>Edit</Button>
            <Button icon={Receipt} onClick={() => setModal("payment")}>Payment</Button>
            {s.status !== "cancelled" && s.status !== "expired" && <Button icon={CircleSlash} onClick={() => cancel(false)}>Cancel</Button>}
            {s.is_active ? <Button variant="danger" icon={Ban} onClick={() => cancel(true)}>Revoke now</Button> : null}
            {isOwner && <Button variant="ghost" icon={Trash2} onClick={remove} aria-label="Delete" />}
          </>}
        />
      </div>

      <div className="space-y-6">
        <Rise i={1}>
          <Card>
            <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
              <Fact label="Customer">{s.customer_id ? <Link className="transition-colors hover:text-accent-2" to={`/customers/${s.customer_id}`}>{s.customer_name}</Link> : <span className="text-faint">None</span>}
                {s.customer_discord && <div className="font-mono text-xs text-faint">{s.customer_discord}</div>}</Fact>
              <Fact label="Discord server">{s.guild_id ? <Code>{s.guild_id}</Code> : <span className="text-faint">Not tied to a server</span>}</Fact>
              <Fact label="Started">{dateTime(s.starts_at)}</Fact>
              <Fact label={s.expires_at && s.expires_at < Date.now() ? "Ended" : "Ends"}><Expires at={s.expires_at} /></Fact>
              <Fact label="Price">{s.price_cents != null ? money(s.price_cents, s.currency || "USD") : <span className="text-faint">—</span>}{s.period && s.period !== "custom" && s.period !== "lifetime" ? <span className="text-dim"> / {s.period}</span> : null}</Fact>
              <Fact label="Auto-renew">{s.auto_renew ? "Yes" : "No"}</Fact>
              <Fact label="Access now">{s.is_active ? <span className="text-ok">Yes</span> : <span className="text-bad">No</span>}</Fact>
              {s.cancelled_at && <Fact label="Cancelled">{dateTime(s.cancelled_at)}</Fact>}
              {s.notes && <div className="sm:col-span-2 lg:col-span-4"><Fact label="Notes"><p className="whitespace-pre-wrap text-dim">{s.notes}</p></Fact></div>}
            </div>
          </Card>
        </Rise>

        <div className="rise-in grid gap-6 lg:grid-cols-5" style={{ animationDelay: "90ms" }}>
          <Card title="History" className="lg:col-span-3" padded={false}>
            {data.events.length ? (
              <ol className="relative px-5 py-4">
                {data.events.map((e, i) => (
                  <li key={e.id} className="relative flex gap-3 pb-4 last:pb-0">
                    {i < data.events.length - 1 && <span className="absolute left-[5px] top-4 h-full w-px bg-line" />}
                    <span className={cx("mt-1.5 size-[11px] shrink-0 rounded-full border-2 border-panel",
                      e.action.includes("revoked") || e.action === "expired" ? "bg-bad" : e.action.includes("cancel") ? "bg-warn" : e.action === "payment" ? "bg-ok" : "bg-accent")} />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm"><span className="font-medium">{EVENT_LABEL[e.action] || e.action}</span>{e.actor && <span className="text-dim"> by {e.actor}</span>}</div>
                      {describeDetail(e.action, e.detail) && <div className="text-xs text-dim">{describeDetail(e.action, e.detail)}</div>}
                      <div className="text-xs text-faint" title={dateTime(e.at)}>{ago(e.at)}</div>
                    </div>
                  </li>
                ))}
              </ol>
            ) : <Empty title="No history" />}
          </Card>
          <div className="space-y-6 lg:col-span-2">
            <Card title="Payments" padded={false}>
              {data.payments.length ? (
                <table className={table.table}>
                  <tbody>
                    {data.payments.map((p) => (
                      <tr key={p.id} className={table.tr}>
                        <td className={table.td}>{date(p.paid_at)}<div className="text-xs text-faint">{[p.method, p.reference].filter(Boolean).join(" · ") || "—"}</div></td>
                        <td className={cx(table.td, "num text-right font-medium")}>{money(p.amount_cents, p.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <Empty icon={Receipt} title="No payments" />}
            </Card>
            <Card title="License keys" padded={false}>
              {data.keys.length ? (
                <ul className="divide-y divide-line">
                  {data.keys.map((k) => (
                    <li key={k.code} className="px-5 py-2.5">
                      <div className="font-mono text-[13px]">{k.code}</div>
                      <div className="text-xs text-faint">{lengthText(k.duration_days)} · redeemed {k.redeemed_at ? ago(k.redeemed_at) : "—"}</div>
                    </li>
                  ))}
                </ul>
              ) : <Empty icon={KeyRound} title="Not from a key" />}
            </Card>
          </div>
        </div>
      </div>

      {modal === "extend" && <ExtendModal sub={s} onClose={() => setModal(null)} onDone={done} />}
      {modal === "edit" && <EditModal sub={s} onClose={() => setModal(null)} onDone={done} />}
      {modal === "payment" && <PaymentModal subscriptionId={s.id} customerId={s.customer_id} productId={s.product_id} currency={s.currency} onClose={() => setModal(null)} onSaved={done} />}
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/subscriptions?tab=subscriptions" className="mb-4 inline-flex items-center gap-1.5 text-[13px] text-dim transition-colors hover:text-fg">
      <ArrowLeft className="size-4" />Subscriptions
    </Link>
  );
}

function ExtendModal({ sub, onClose, onDone }: { sub: SubRow; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [days, setDays] = useState(30);
  const [payment, setPayment] = useState(centsToInput(sub.price_cents));
  const [method, setMethod] = useState("");
  const [reference, setReference] = useState("");
  const [record, setRecord] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = sub.expires_at != null && sub.expires_at > Date.now();
  const base = running ? sub.expires_at! : Date.now();
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await post(`/subscriptions/${sub.id}/extend`, { days, ...(record && payment ? { payment, payment_method: method || null, payment_reference: reference || null } : {}) });
      toast("success", days === 0 ? "Now lifetime" : `Extended by ${lengthText(days)}`);
      onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={running ? "Extend subscription" : "Renew subscription"}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={submit}>{days === 0 ? "Make lifetime" : `Add ${lengthText(days)}`}</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        <Field label="Add" hint={days === 0 ? "No end date." : `New end: ${dateTime(base + days * 86400_000)}${running ? " (added on top of the current end)" : " (counted from now)"}`}>
          <div className="flex flex-wrap items-center gap-3">
            <DayPicker value={days} onChange={setDays} />
            <div className="flex items-center gap-2">
              <Input type="number" min={0} value={days} onChange={(e) => setDays(Math.max(0, Number(e.target.value) || 0))} className="w-24" />
              <span className="text-xs text-dim">days</span>
            </div>
          </div>
        </Field>
        <div className="rounded-xl border border-line p-4">
          <Toggle checked={record} onChange={setRecord} label="Record a payment" description="Adds it to this subscription's payments" />
          {record && (
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <Field label={`Amount (${sub.currency || "USD"})`}><Input value={payment} onChange={(e) => setPayment(e.target.value)} inputMode="decimal" /></Field>
              <Field label="Method"><Input value={method} onChange={(e) => setMethod(e.target.value)} /></Field>
              <Field label="Reference"><Input value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

function EditModal({ sub, onClose, onDone }: { sub: SubRow; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const products = useProducts();
  const plans = (products.data?.plans || []).filter((p) => p.product_id === sub.product_id);
  const [f, setF] = useState({
    plan_id: sub.plan_id ? String(sub.plan_id) : "", guild_id: sub.guild_id || "", auto_renew: !!sub.auto_renew,
    price: centsToInput(sub.price_cents), notes: sub.notes || "",
    status: ["active", "trial", "past_due", "cancelled", "expired"].includes(sub.status) ? sub.status : "active",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [f]);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await patch(`/subscriptions/${sub.id}`, {
        plan_id: f.plan_id ? Number(f.plan_id) : null, guild_id: f.guild_id.trim() || null, auto_renew: f.auto_renew,
        price: f.price.trim() || null, notes: f.notes.trim() || null, status: f.status,
      });
      toast("success", "Saved");
      onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={`Edit subscription #${sub.id}`}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={submit}>Save</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Plan">
            <Select value={f.plan_id} onChange={(e) => setF({ ...f, plan_id: e.target.value })}>
              {plans.map((p) => <option key={p.id} value={p.id}>{p.name}{p.active ? "" : " (off)"}</option>)}
              <option value="">Custom (no plan)</option>
            </Select>
          </Field>
          <Field label="Status" hint="Use Extend / Cancel for the usual changes">
            <Select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
              <option value="active">Active</option>
              <option value="trial">Trial</option>
              <option value="past_due">Past due</option>
              <option value="cancelled">Cancelled</option>
              <option value="expired">Expired</option>
            </Select>
          </Field>
        </div>
        <Field label="Discord server ID"><Input value={f.guild_id} onChange={(e) => setF({ ...f, guild_id: e.target.value })} inputMode="numeric" /></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={`Price (${sub.currency || "USD"})`}><Input value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} inputMode="decimal" /></Field>
          <div className="pt-6"><Toggle checked={f.auto_renew} onChange={(v) => setF({ ...f, auto_renew: v })} label="Auto-renews" /></div>
        </div>
        <Field label="Notes"><Textarea value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} rows={3} /></Field>
      </div>
    </Modal>
  );
}
