import { useState } from "react";
import { AlertTriangle, CodeXml, KeyRound, Plus, Trash2 } from "lucide-react";
import { del, post, useApi } from "../../lib/api";
import { ago, date } from "../../lib/format";
import { useCan, useMe } from "../../lib/session";
import { useConfirm, useToast } from "../../components/feedback";
import { Badge, Button, Card, Code, CopyButton, Empty, ErrorBox, Field, IconButton, Input, Loading, Modal, Notice, Select, TabPanel, Tabs, cx, table } from "../../components/ui";
import { errText, useProducts } from "./shared";

interface ApiKey {
  id: number; product_id: string; product_name: string; name: string; prefix: string; created_by: string | null;
  created_at: number; last_used_at: number | null; revoked: number;
}

export function ApiKeysTab() {
  const canView = useCan("admin");
  const isOwner = useCan("owner");
  const toast = useToast();
  const confirm = useConfirm();
  const { data, error, loading, reload } = useApi<{ keys: ApiKey[] }>(canView ? "/api-keys" : null);
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);

  const revoke = async (k: ApiKey) => {
    if (!(await confirm({ title: `Revoke "${k.name}"?`, body: "Bots using this key stop getting license answers right away.", confirmLabel: "Revoke key", danger: true }))) return;
    try {
      await del(`/api-keys/${k.id}`);
      toast("success", "API key revoked");
      reload();
    } catch (e) {
      toast("error", errText(e));
    }
  };

  return (
    <div className="space-y-6">
      <Card padded={false} title="API keys" subtitle="Each bot gets a key for its product, so it can check licenses and redeem license keys through the panel."
        actions={isOwner && <Button variant="primary" size="sm" icon={Plus} onClick={() => setCreating(true)}>Create API key</Button>}>
        {!canView ? <Empty icon={KeyRound} title="Admins only">Ask an owner or admin for access.</Empty>
          : error ? <ErrorBox error={error} onRetry={reload} className="m-4" />
          : loading && !data ? <Loading />
          : !data?.keys.length ? <Empty icon={KeyRound} title="No API keys yet">Create one per bot, then put it in that bot's settings (for example a <Code>LICENSE_API_KEY</Code> line in its .env).</Empty>
          : (
            <div className={table.wrap}>
              <table className={table.table}>
                <thead>
                  <tr>
                    <th className={table.th}>Name</th>
                    <th className={table.th}>Product</th>
                    <th className={table.th}>Key</th>
                    <th className={table.th}>Last used</th>
                    <th className={table.th}>Created</th>
                    <th className={table.th} />
                  </tr>
                </thead>
                <tbody>
                  {data.keys.map((k) => (
                    <tr key={k.id} className={cx(table.tr, !!k.revoked && "opacity-50")}>
                      <td className={cx(table.td, "font-medium")}>{k.name} {k.revoked ? <Badge tone="bad">revoked</Badge> : null}</td>
                      <td className={table.td}>{k.product_name}</td>
                      <td className={table.td}><Code>{k.prefix}…</Code></td>
                      <td className={cx(table.td, "text-dim")}>{k.last_used_at ? ago(k.last_used_at) : "never"}</td>
                      <td className={cx(table.td, "text-dim")}>{date(k.created_at)}{k.created_by ? ` · ${k.created_by}` : ""}</td>
                      <td className={cx(table.td, "text-right")}>{isOwner && !k.revoked && <IconButton icon={Trash2} label="Revoke" onClick={() => revoke(k)} />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </Card>
      <ApiDocs />
      {creating && <CreateKey onClose={() => setCreating(false)} onCreated={(k) => { setCreating(false); setNewKey(k); reload(); }} />}
      {newKey && (
        <Modal open onClose={() => setNewKey(null)} title="Your new API key" footer={<Button variant="primary" onClick={() => setNewKey(null)}>I've saved it</Button>}>
          <Notice tone="warn" icon={AlertTriangle} className="mb-4">This is the only time the key is shown. Only a hash is stored, so copy it into your bot's settings now.</Notice>
          <div className="flex items-center gap-2 rounded-lg border border-line bg-bg p-3">
            <code className="min-w-0 flex-1 break-all font-mono text-[13px]">{newKey}</code>
            <CopyButton text={newKey} />
          </div>
        </Modal>
      )}
    </div>
  );
}

function CreateKey({ onClose, onCreated }: { onClose: () => void; onCreated: (key: string) => void }) {
  const products = useProducts();
  const [productId, setProductId] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const product = productId || products.data?.products[0]?.id || "";
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ key: string }>("/api-keys", { product_id: product, name });
      onCreated(res.key);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title="Create API key"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={submit} disabled={!product || !name.trim()}>Create key</Button></>}>
      <div className="space-y-4">
        {error && <ErrorBox error={error} />}
        {products.data && !products.data.products.length && <Notice tone="warn">Create a product first.</Notice>}
        <Field label="Product" hint="The key only sees this product's licenses.">
          <Select value={product} onChange={(e) => setProductId(e.target.value)}>
            {products.data?.products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </Field>
        <Field label="Name"><Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Server Manager on the VPS" /></Field>
      </div>
    </Modal>
  );
}

function Snippet({ code }: { code: string }) {
  return (
    <div className="relative">
      <div className="absolute right-2 top-2"><CopyButton text={code} /></div>
      <pre className="overflow-x-auto rounded-lg border border-line bg-bg p-3 pr-20 font-mono text-[12px] leading-5 text-fg/90">{code}</pre>
    </div>
  );
}

function ApiDocs() {
  const me = useMe();
  const [lang, setLang] = useState<"http" | "js" | "py">("http");
  const base = (me.app.publicUrl && !location.hostname.match(/^(localhost|127\.0\.0\.1)$/) ? me.app.publicUrl : location.origin).replace(/\/+$/, "");
  const http = `# Is a Discord server licensed?
GET ${base}/api/v1/license/<guildId>
Authorization: Bearer bcp_...
→ { "active": true, "status": "active", "plan": { "id": 1, "name": "Pro", "features": ["tickets"] },
    "expires_at": 1767225600000, "lifetime": false }
→ { "active": false }   (no running subscription)

# Redeem a key (from a /redeem command)
POST ${base}/api/v1/license/redeem
{ "code": "SRVMGR-ABCD-EFGH-JKLM", "guild_id": "123…", "discord_user_id": "456…", "discord_username": "name" }
→ { "ok": true, "license": { ...same as above } }   or   { "ok": false, "error": "That key has already been used." }

# Licenses tied to a key instead of a server (e.g. a FiveM resource)
POST ${base}/api/v1/license/key
{ "code": "SRVMGR-ABCD-EFGH-JKLM" }
→ { "exists": true, "key_status": "redeemed", "active": true, ... }`;
  const js = `// discord.js (Node 18+): cache the answer for a few minutes instead of asking on every command
const LICENSE_API = "${base}/api/v1";
const cache = new Map();

async function license(guildId) {
  const hit = cache.get(guildId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.data;
  const res = await fetch(\`\${LICENSE_API}/license/\${guildId}\`, {
    headers: { Authorization: \`Bearer \${process.env.LICENSE_API_KEY}\` },
  });
  const data = res.ok ? await res.json() : { active: false };
  cache.set(guildId, { at: Date.now(), data });
  return data;
}

async function redeem(interaction, code) {
  const res = await fetch(\`\${LICENSE_API}/license/redeem\`, {
    method: "POST",
    headers: { Authorization: \`Bearer \${process.env.LICENSE_API_KEY}\`, "Content-Type": "application/json" },
    body: JSON.stringify({ code, guild_id: interaction.guildId, discord_user_id: interaction.user.id,
                           discord_username: interaction.user.username }),
  });
  cache.delete(interaction.guildId);
  return res.json(); // { ok, license } or { ok: false, error }
}

// if (!(await license(interaction.guildId)).active) return interaction.reply("This server needs a subscription.");`;
  const py = `# discord.py with aiohttp
import os, time, aiohttp

LICENSE_API = "${base}/api/v1"
HEADERS = {"Authorization": f"Bearer {os.environ['LICENSE_API_KEY']}"}
_cache: dict[int, tuple[float, dict]] = {}

async def license(guild_id: int) -> dict:
    hit = _cache.get(guild_id)
    if hit and time.monotonic() - hit[0] < 300:
        return hit[1]
    async with aiohttp.ClientSession(headers=HEADERS) as s:
        async with s.get(f"{LICENSE_API}/license/{guild_id}") as r:
            data = await r.json() if r.status == 200 else {"active": False}
    _cache[guild_id] = (time.monotonic(), data)
    return data

async def redeem(interaction, code: str) -> dict:
    payload = {"code": code, "guild_id": str(interaction.guild_id),
               "discord_user_id": str(interaction.user.id), "discord_username": interaction.user.name}
    async with aiohttp.ClientSession(headers=HEADERS) as s:
        async with s.post(f"{LICENSE_API}/license/redeem", json=payload) as r:
            _cache.pop(interaction.guild_id, None)
            return await r.json()  # {"ok": True, "license": {...}} or {"ok": False, "error": "..."}

# if not (await license(interaction.guild_id))["active"]: ...`;
  return (
    <Card title="How bots check a license" icon={CodeXml} padded={false}>
      <Tabs className="px-2" value={lang} onChange={setLang}
        tabs={[{ id: "http", label: "HTTP" }, { id: "js", label: "discord.js" }, { id: "py", label: "discord.py" }]} />
      <div className="space-y-3 p-5">
        <p className="text-sm text-dim">
          Send the API key as <Code>Authorization: Bearer …</Code>. Server IDs and user IDs are strings. Times are unix milliseconds.
          Keep the key in the bot's <Code>.env</Code>, never in code you push to GitHub.
        </p>
        <TabPanel value={lang} order={["http", "js", "py"]}>
          <Snippet code={lang === "http" ? http : lang === "js" ? js : py} />
        </TabPanel>
      </div>
    </Card>
  );
}
