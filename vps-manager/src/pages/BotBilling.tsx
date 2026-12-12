import { useEffect, useState } from "react";
import { Link } from "react-router";
import { AlertTriangle, CheckCircle2, Clock, ExternalLink, Lock, LockOpen, PauseCircle, Receipt } from "lucide-react";
import { patch, post, useApi } from "../lib/api";
import { ago, date, dateTime, money } from "../lib/format";
import { useCan, type Billing, type Bot, type Payment } from "../lib/session";
import { useConfirm, useToast } from "../components/feedback";
import { Badge, Button, Card, Field, Input, Notice, Select, Toggle, type Tone } from "../components/ui";
import { errText, Fact, StatusBadge, type SubRow } from "./subs/shared";

/** Payment mode, for every tab: the bot is online but shows only the payment notice (null when it's off) */
export function PaymentBanner({ bot, onOpen, className }: { bot: Bot; onOpen?: () => void; className?: string }) {
  const p = bot.payment;
  if (!p?.on) return null;
  return (
    <Notice tone="bad" icon={Lock} className={className}>
      <b>Payment mode is on{p.since ? ` (since ${dateTime(Date.parse(p.since))})` : ""}.</b> {bot.name} is online, but every message, panel and reply
      in Discord says “{p.notice}” and the logs are paused.
      {onOpen && <>{" "}<button className="font-medium underline underline-offset-2" onClick={onOpen}>Billing tab</button> turns it off.</>}
    </Notice>
  );
}

const nf = new Intl.NumberFormat();
const plural = (n: number, one: string, many: string) => `${nf.format(n)} ${n === 1 ? one : many}`;

/** The notice as Discord shows it: the card the bots post everywhere (noticeCard in the bot's src/paymentHold.js) */
function NoticePreview({ bot, p }: { bot: Bot; p: Payment }) {
  // The bot adds a "Contact" button for its owner while the notice names them: @pmxl for Da Trenches, @wjnq for Novel
  const contact = p.notice.match(/(?:^|[^\w])@([\w.]*\w)/)?.[1];
  const strong = "font-semibold text-white";
  return (
    <div className="max-w-xl rounded-lg border-l-4 border-l-[#f59e0b] bg-[#2b2d31] px-4 py-3.5 text-sm leading-relaxed text-[#dbdee1] shadow-lg shadow-black/25">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-[19px] font-bold leading-tight text-white">⚠️ Payment not received</div>
          <p className="mt-1.5">{p.notice.split(/(@[\w.]*\w)/).map((part, i) => (part.startsWith("@") ? <b key={i} className={strong}>{part}</b> : part))}</p>
        </div>
        <div className="grid size-16 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-[#f59e0b]/30 to-[#f59e0b]/5 ring-1 ring-[#f59e0b]/30"
          title="In Discord, the bot's own picture">
          <Lock className="size-7 text-[#f59e0b]" />
        </div>
      </div>
      <div className="my-3 h-px bg-white/10" />
      <p>🔒 <b className={strong}>On hold:</b> commands, buttons, panels and logs</p>
      <p>✅ <b className={strong}>Once it's paid:</b> everything comes back exactly as it was</p>
      <p className="mt-0.5 text-xs text-[#949ba4]">{bot.name}{p.on && p.since ? ` · on hold since ${dateTime(Date.parse(p.since))}` : ""}</p>
      {contact && (
        <span className="mt-3 inline-flex select-none items-center gap-1.5 rounded-[4px] bg-[#4e5058] px-3.5 py-1.5 font-medium text-white">
          💬 Contact @{contact} <ExternalLink className="size-3.5 opacity-75" />
        </span>
      )}
    </div>
  );
}

/** How far the bots are with every other message they posted: swapping them for the notice, or putting them back */
function PaymentProgressView({ p }: { p: Payment }) {
  const g = p.progress;
  if (!g) return null;
  const swapping = g.phase === "swapping" || g.phase === "swapped";
  if (swapping !== p.on) return null; // from before the last switch: the bots are still switching
  const running = g.phase === "swapping" || g.phase === "restoring";
  if (!running && !p.on && (!g.total || (g.finished && Date.now() - Date.parse(g.finished) > 86_400_000))) return null;
  const paused = running && !!g.updated && Date.now() - Date.parse(g.updated) > 90_000;
  const pct = g.total ? Math.min(100, Math.round((g.done / g.total) * 100)) : 100;
  const notes = [
    g.failed ? `${plural(g.failed, "message", "messages")} couldn't be changed${p.on ? "" : " yet: they're tried again at the next start"}` : null,
    g.skipped ? (p.on ? `${plural(g.skipped, "message stays as it was", "messages stay as they were")}, in channels that can't be changed: their buttons only answer with the notice`
      : `${plural(g.skipped, "message is", "messages are")} in channels that can't be reached right now: they're put back at the next start`) : null,
  ].filter(Boolean);
  return (
    <div className="space-y-2">
      <p className="text-sm">
        {running
          ? (p.on
            ? <>Swapping every other message (log cards, welcome cards, tickets…) for the notice: <b>{nf.format(g.done)}</b> of {nf.format(g.total)}</>
            : <>Putting every message back as it was: <b>{nf.format(g.done)}</b> of {nf.format(g.total)}</>)
          : (p.on
            ? <>Every message shows the notice: <b>{nf.format(g.done + g.already)}</b> in {plural(g.channels, "channel", "channels")}.</>
            : <>{g.failed || g.skipped ? "" : "All "}<b>{nf.format(g.done)}</b> {g.done === 1 ? "message was" : "messages were"} put back as they were{g.finished ? ` (${dateTime(Date.parse(g.finished))})` : ""}.</>)}
        {paused && <span className="text-dim"> · paused while the bot isn't running</span>}
      </p>
      {running && (
        <div className="h-1.5 w-full max-w-md overflow-hidden rounded-full bg-white/10">
          <div className="h-full rounded-full bg-[#f59e0b] transition-[width] duration-700" style={{ width: `${pct}%` }} />
        </div>
      )}
      {notes.length > 0 && <p className="text-xs text-dim">{notes.join(" · ")}</p>}
    </div>
  );
}

/** Payment mode's switch (bots.json "payment"). Owners only, like the rest of billing: it's how an unpaid bot is held. */
function PaymentCard({ bot, reload }: { bot: Bot; reload: () => void }) {
  const isOwner = useCan("owner");
  const toast = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const p = bot.payment;
  if (!p) return null;
  const flip = async (on: boolean) => {
    const ok = await confirm(on ? {
      title: `Turn on payment mode for ${bot.name}?`,
      body: <>{bot.name} stays online, but within about 15 seconds every panel, card and reply in Discord says “<b>{p.notice}</b>” and the logs stop, until you turn it off here. Then every other message it ever posted (log cards, welcome cards, tickets…) is saved and swapped for the notice too, the newest first: about a minute for every 1,500 messages.</>,
      confirmLabel: "Turn on payment mode",
      danger: true,
    } : {
      title: `Turn off payment mode for ${bot.name}?`,
      body: `${bot.name} goes back to normal within about 15 seconds: every panel and card goes back to how it was and the logs carry on, then every other message is put back too, the newest first (about a minute for every 1,500 messages).`,
      confirmLabel: "Turn off payment mode",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await post(`/bots/${bot.id}/payment`, { on });
      toast("success", on ? `Payment mode is on: ${bot.name} switches in about 15 seconds` : `Payment mode is off: ${bot.name} goes back to normal in about 15 seconds`);
      reload();
    } catch (e) {
      toast("error", errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Payment mode" subtitle={isOwner ? "Holds the bot until it's paid, without turning it off" : "Only owners can change this."}
      actions={p.on ? <Badge tone="bad"><Lock className="size-3" />On</Badge> : <Badge tone="ok">Off</Badge>}>
      <div className="max-w-2xl space-y-4">
        <p className="text-sm text-dim">
          While it's on, {bot.name} stays online, but every message it ever posted (panels, cards, log cards…) and every reply shows this notice
          instead, and the logs stop. Each message is saved first: turning it off puts every one back as it was.
        </p>
        <NoticePreview bot={bot} p={p} />
        <PaymentProgressView p={p} />
        {p.since && <p className="text-xs text-dim">{p.on ? "On" : "Off"} since {dateTime(Date.parse(p.since))}{p.by ? ` · by ${p.by}` : ""}</p>}
        {p.error && <Notice tone="warn" icon={AlertTriangle}>VPS Manager {p.error}: {bot.name} keeps the mode it's in.</Notice>}
        {isOwner && (
          p.on
            ? <Button variant="primary" icon={LockOpen} loading={busy} onClick={() => flip(false)}>Turn off payment mode</Button>
            : <Button variant="danger" icon={Lock} loading={busy} onClick={() => flip(true)}>Turn on payment mode</Button>
        )}
      </div>
    </Card>
  );
}

/** One-line summary of where a bot's billing stands, for badges. Null when billing isn't set up. */
export function billingBadge(b: Billing | null | undefined): { tone: Tone; label: string } | null {
  if (!b || b.state === "none") return null;
  if (b.suspendedAt) return { tone: "bad", label: "Off: unpaid" };
  if (b.state === "unpaid") return { tone: "bad", label: "Unpaid" };
  if (b.state === "grace") return { tone: "warn", label: "Overdue" };
  if (b.state === "due_soon") return { tone: "warn", label: `Due ${date(b.paidUntil)}` };
  return null; // paid: nothing to flag
}

function Summary({ bot, b }: { bot: Bot; b: Billing }) {
  if (b.state === "none") {
    return (
      <Notice tone="neutral" icon={Receipt}>
        Not linked to a subscription. Pick the subscription that pays for {bot.name} below, and the panel can turn it off when it isn't paid.
      </Notice>
    );
  }
  if (b.suspendedAt) {
    return (
      <Notice tone="bad" icon={PauseCircle}>
        <b>Turned off {ago(b.suspendedAt)}</b> because the subscription isn't paid{b.paidUntil ? ` (it ran out ${date(b.paidUntil)})` : ""}.
        {" "}{b.autoResume ? "Record a payment or extend it and the bot starts again within a minute." : "Record a payment or extend it, then start the bot."}
      </Notice>
    );
  }
  if (b.state === "unpaid") {
    return (
      <Notice tone="warn" icon={AlertTriangle}>
        Not paid{b.paidUntil ? ` since ${date(b.paidUntil)}` : ""}. {b.enforce ? "The bot is being turned off." : "\"Turn off when unpaid\" is off, so the bot keeps running."}
      </Notice>
    );
  }
  if (b.state === "grace") {
    return (
      <Notice tone="warn" icon={Clock}>
        Overdue since {date(b.paidUntil)}.{b.enforce ? ` The bot turns off ${date(b.offAt)} unless it's paid.` : ""}
      </Notice>
    );
  }
  return (
    <Notice tone={b.state === "due_soon" ? "warn" : "ok"} icon={b.state === "due_soon" ? Clock : CheckCircle2}>
      {b.paidUntil ? <>Paid until <b>{date(b.paidUntil)}</b>.</> : "Paid for life."}
      {b.state === "due_soon" && b.enforce ? ` If it isn't renewed the bot turns off ${date(b.offAt)}.` : ""}
    </Notice>
  );
}

export function BillingTab({ bot, reload }: { bot: Bot; reload: () => void }) {
  const isOwner = useCan("owner");
  const toast = useToast();
  const b: Billing = bot.billing ?? {
    subscriptionId: null, enforce: false, graceDays: 0, autoResume: true, suspendedAt: null, state: "none", paidUntil: null, offAt: null,
    status: null, customer: null, product: null, plan: null, priceCents: null, currency: null,
  };
  const subs = useApi<{ subscriptions: SubRow[] }>(isOwner ? "/subscriptions?status=all" : null);
  const [form, setForm] = useState({ subscriptionId: b.subscriptionId, enforce: b.enforce, graceDays: String(b.graceDays), autoResume: b.autoResume });
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setForm({ subscriptionId: b.subscriptionId, enforce: b.enforce, graceDays: String(b.graceDays), autoResume: b.autoResume });
  }, [b.subscriptionId, b.enforce, b.graceDays, b.autoResume]);

  const dirty = form.subscriptionId !== b.subscriptionId || form.enforce !== b.enforce || form.graceDays !== String(b.graceDays) || form.autoResume !== b.autoResume;
  const save = async () => {
    setSaving(true);
    try {
      await patch(`/bots/${bot.id}/billing`, { ...form, graceDays: Number(form.graceDays) || 0 });
      toast("success", "Billing saved");
      reload();
    } catch (e) {
      toast("error", errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <PaymentCard bot={bot} reload={reload} />
      <Summary bot={bot} b={b} />

      {b.subscriptionId && (
        <Card title="Subscription" actions={
          <Link to={`/subscriptions/${b.subscriptionId}`}><Button size="sm" icon={Receipt}>Record payment or extend</Button></Link>
        }>
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            <Fact label="Customer">{b.customer || "—"}</Fact>
            <Fact label="Product">{b.product}{b.plan ? ` · ${b.plan}` : ""}</Fact>
            <Fact label="Price">{b.priceCents != null ? money(b.priceCents, b.currency || "USD") : "—"}</Fact>
            <Fact label="Status">{b.status ? <StatusBadge status={b.status} /> : "—"}</Fact>
            <Fact label="Paid until">{b.paidUntil ? date(b.paidUntil) : "Lifetime"}</Fact>
            <Fact label="Turns off">{b.enforce ? (b.offAt ? date(b.offAt) : "Only if ended") : "Never (not enforced)"}</Fact>
          </div>
        </Card>
      )}

      <Card title="Settings" subtitle={isOwner ? undefined : "Only owners can change these."}>
        <div className="max-w-xl space-y-5">
          <Field label="Paid for by">
            {isOwner ? (
              <Select value={form.subscriptionId ?? ""} onChange={(e) => {
                const v = e.target.value ? Number(e.target.value) : null;
                setForm((f) => ({ ...f, subscriptionId: v, enforce: v ? f.enforce : false }));
              }}>
                <option value="">Nothing (free / your own bot)</option>
                {(subs.data?.subscriptions || []).map((s) => (
                  <option key={s.id} value={s.id}>
                    #{s.id} · {s.customer_name || "No customer"} · {s.product_name}{s.plan_name ? ` (${s.plan_name})` : ""} · {s.status}
                    {s.expires_at ? ` · until ${date(s.expires_at)}` : " · lifetime"}
                  </option>
                ))}
              </Select>
            ) : (
              <div className="text-sm">{b.subscriptionId ? `#${b.subscriptionId} · ${b.customer || "No customer"}` : "Nothing"}</div>
            )}
          </Field>
          <Toggle checked={form.enforce} disabled={!isOwner || !form.subscriptionId} onChange={(v) => setForm((f) => ({ ...f, enforce: v }))}
            label="Turn off when unpaid"
            description="Stops the bot once the subscription runs out (plus the grace days), and keeps it off until it's paid." />
          <Field label="Grace period" hint="Days after the due date before the bot is turned off. Cancelled subscriptions get none.">
            <div className="flex items-center gap-2">
              <Input type="number" min={0} max={60} className="w-24" value={form.graceDays} disabled={!isOwner}
                onChange={(e) => setForm((f) => ({ ...f, graceDays: e.target.value }))} />
              <span className="text-sm text-dim">days</span>
            </div>
          </Field>
          <Toggle checked={form.autoResume} disabled={!isOwner} onChange={(v) => setForm((f) => ({ ...f, autoResume: v }))}
            label="Start it again when paid"
            description="When a payment is recorded or the subscription is extended, the bot starts on its own." />
          {isOwner && (
            <div className="flex items-center gap-3 pt-1">
              <Button variant="primary" loading={saving} disabled={!dirty} onClick={save}>Save</Button>
              {b.enforce && <Badge tone="ok">Enforced</Badge>}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
