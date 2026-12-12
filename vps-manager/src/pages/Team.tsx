import { useState } from "react";
import { LogOut, Shield, Trash2, UserPlus, Users } from "lucide-react";
import { del, patch, post, useApi } from "../lib/api";
import { ago } from "../lib/format";
import { useCan, useMe, type Role } from "../lib/session";
import { useConfirm, useToast } from "../components/feedback";
import { Avatar, Badge, Button, Card, ErrorBox, Field, IconButton, Input, Loading, Modal, PageHeader, Select, cx, table } from "../components/ui";

interface Member { id: string; username: string; avatar: string | null; role: Role; created_at: number; last_login: number | null; sessions: number; envOwner: boolean }

const ROLE_HELP: Record<Role, string> = {
  owner: "Everything, including the team, settings, linking repos, force updates and API keys.",
  admin: "Start, stop, restart and update bots, read logs, manage subscriptions and keys.",
  viewer: "Can look at status, history and subscriptions. Can't change anything.",
};

export function Team() {
  const me = useMe();
  const isOwner = useCan("owner");
  const toast = useToast();
  const confirm = useConfirm();
  const { data, error, loading, reload } = useApi<{ users: Member[] }>("/team");
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ id: "", name: "", role: "admin" as Role });

  async function add() {
    try {
      await post("/team", form);
      toast("success", "Added. They can log in with Discord now.");
      setAdding(false);
      setForm({ id: "", name: "", role: "admin" });
      reload();
    } catch (e: any) {
      toast("error", e.message);
    }
  }

  async function setRole(m: Member, role: Role) {
    try {
      await patch(`/team/${m.id}`, { role });
      toast("success", `${m.username || m.id} is now ${role}`);
      reload();
    } catch (e: any) {
      toast("error", e.message);
    }
  }

  async function remove(m: Member) {
    if (!(await confirm({ title: `Remove ${m.username || m.id}?`, danger: true, confirmLabel: "Remove", body: "They're logged out everywhere and can't log in again unless re-added." }))) return;
    try {
      await del(`/team/${m.id}`);
      reload();
    } catch (e: any) {
      toast("error", e.message);
    }
  }

  return (
    <>
      <PageHeader title="Team" subtitle="People who can log in to the panel with Discord."
        actions={<>
          <Button icon={LogOut} onClick={async () => { await post("/sessions/revoke-all"); toast("success", "Logged out of your other devices"); }}>Log out other devices</Button>
          {isOwner && <Button variant="primary" icon={UserPlus} onClick={() => setAdding(true)}>Add person</Button>}
        </>} />
      <div className="mb-6 grid gap-3 md:grid-cols-3">
        {(Object.keys(ROLE_HELP) as Role[]).map((r, i) => (
          <div key={r} className="card rise-in p-5" style={{ animationDelay: `${i * 45}ms` }}>
            <div className="flex items-center gap-2 text-sm font-semibold capitalize"><Shield className="size-4 text-faint" />{r}</div>
            <p className="mt-1.5 text-[13px] text-dim">{ROLE_HELP[r]}</p>
          </div>
        ))}
      </div>
      <Card padded={false} title="Members" icon={Users}>
        {error ? <ErrorBox error={error} className="m-4" /> : loading && !data ? <Loading /> : (
          <div className={table.wrap}>
            <table className={table.table}>
              <thead><tr>{["Person", "Role", "Last login", "Sessions", ""].map((h, i) => <th key={i} className={table.th}>{h}</th>)}</tr></thead>
              <tbody>
                {data?.users.map((m) => (
                  <tr key={m.id} className={table.tr}>
                    <td className={table.td}>
                      <div className="flex items-center gap-3">
                        <Avatar id={m.id} avatar={m.avatar} name={m.username || "?"} size={32} />
                        <div>
                          <div className="font-medium">{m.username || <span className="text-dim">Hasn't logged in yet</span>}{m.id === me.user.id && <Badge className="ml-2">you</Badge>}</div>
                          <div className="font-mono text-xs text-faint">{m.id}</div>
                        </div>
                      </div>
                    </td>
                    <td className={table.td}>
                      {isOwner && !m.envOwner ? (
                        <Select value={m.role} onChange={(e) => setRole(m, e.target.value as Role)} className="w-32">
                          <option value="owner">Owner</option><option value="admin">Admin</option><option value="viewer">Viewer</option>
                        </Select>
                      ) : <Badge tone={m.role === "owner" ? "accent" : "neutral"}>{m.role}{m.envOwner ? " (OWNER_IDS)" : ""}</Badge>}
                    </td>
                    <td className={cx(table.td, "text-dim")}>{m.last_login ? ago(m.last_login) : "never"}</td>
                    <td className={cx(table.td, "num text-dim")}>{m.sessions}</td>
                    <td className={cx(table.td, "text-right")}>
                      {isOwner && m.id !== me.user.id && !m.envOwner && <IconButton icon={Trash2} label="Remove" onClick={() => remove(m)} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Modal open={adding} onClose={() => setAdding(false)} title="Add a person"
        footer={<><Button variant="ghost" onClick={() => setAdding(false)}>Cancel</Button><Button variant="primary" onClick={add} disabled={!/^\d{15,21}$/.test(form.id)}>Add</Button></>}>
        <div className="space-y-4">
          <Field label="Discord user ID" hint="Discord → Settings → Advanced → Developer Mode, then right-click the person → Copy User ID">
            <Input value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value.trim() })} placeholder="123456789012345678" />
          </Field>
          <Field label="Name (optional)" hint="Replaced by their Discord name when they log in"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Role" hint={ROLE_HELP[form.role]}>
            <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
              <option value="admin">Admin</option><option value="viewer">Viewer</option><option value="owner">Owner</option>
            </Select>
          </Field>
        </div>
      </Modal>
    </>
  );
}
