import { useState } from "react";
import { Bell, CheckCircle2, KeyRound, Plug, Send, Server, XCircle } from "lucide-react";
import { Github } from "../components/GithubIcon";
import { post, put, useApi } from "../lib/api";
import { useCan, useMe } from "../lib/session";
import { useToast } from "../components/feedback";
import { Button, Card, Code, Empty, ErrorBox, Field, Input, Loading, PageHeader } from "../components/ui";
import { Rise } from "./subs/shared";

interface SettingsData {
  alertWebhook: string | null; alertWebhookSet: boolean; publicUrl: string;
  control: { ok: boolean; error?: string; version?: string; hostname?: string; bots?: number };
  github: { token: boolean; webhookSecret: boolean }; discordLogin: boolean;
}

function Check({ ok, label, hint }: { ok: boolean; label: string; hint?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-2.5">
      {ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-ok" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-faint" />}
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {hint && <div className="mt-0.5 text-xs text-dim">{hint}</div>}
      </div>
    </div>
  );
}

export function SettingsPage() {
  const isOwner = useCan("owner");
  const me = useMe();
  const toast = useToast();
  const { data, error, loading, reload } = useApi<SettingsData>(isOwner ? "/settings" : null);
  const [webhook, setWebhook] = useState("");
  const [saving, setSaving] = useState(false);

  if (!isOwner) return <Empty title="Only owners can see settings" />;
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox error={error} onRetry={reload} />;
  if (!data) return null;

  async function saveWebhook(value: string | null) {
    setSaving(true);
    try {
      await put("/settings", { alertWebhook: value });
      toast("success", value ? "Alert webhook saved" : "Alerts turned off");
      setWebhook("");
      reload();
    } catch (e: any) {
      toast("error", e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <PageHeader title="Settings" subtitle={`${me.app.name} ${me.app.version}`} />
      {/* The cards rise in one after the other once the settings have loaded; saving reloads them in place, without replaying it */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Rise i={0}>
          <Card title="Discord alerts" icon={Bell} subtitle="Bot down / back up, deploys, failed actions, subscriptions ending">
            <p className="mb-3 text-sm text-dim">
              Current: {data.alertWebhookSet ? <Code className="break-words">{data.alertWebhook}</Code> : <span className="text-faint">off</span>}
            </p>
            <Field label="Discord webhook URL" hint="Channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL">
              <Input value={webhook} onChange={(e) => setWebhook(e.target.value)} placeholder="https://discord.com/api/webhooks/…" />
            </Field>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="primary" loading={saving} disabled={!webhook} onClick={() => saveWebhook(webhook)}>Save</Button>
              {data.alertWebhookSet && <Button icon={Send} onClick={async () => {
                try { await post("/settings/test-alert"); toast("success", "Test alert sent"); } catch (e: any) { toast("error", e.message); }
              }}>Send test</Button>}
              {data.alertWebhookSet && <Button variant="ghost" onClick={() => saveWebhook(null)}>Turn off</Button>}
            </div>
          </Card>
        </Rise>

        <Rise i={1}>
          <Card title="VPS" icon={Server}>
            <div className="divide-y divide-line">
              <Check ok={data.control.ok} label={data.control.ok ? `Running on ${data.control.hostname}, managing ${data.control.bots} bots` : "Bot control isn't working"}
                hint={data.control.ok ? <>Add or change bots in <Code>bots.json</Code> in the panel folder; changes apply right away.</> : data.control.error} />
              <Check ok={data.publicUrl.startsWith("https://")} label={`Public address: ${data.publicUrl}`} hint="Served through your Cloudflare Tunnel (cloudflared)." />
            </div>
          </Card>
        </Rise>

        <Rise i={2}>
          <Card title="GitHub" icon={Github}>
            <div className="divide-y divide-line">
              <Check ok={data.github.webhookSecret} label="Webhook secret (GITHUB_WEBHOOK_SECRET)" hint="Needed for deploy on push." />
              <Check ok={data.github.token} label="GitHub token (GITHUB_TOKEN)" hint="Optional: lets the panel list your repos and create push webhooks by itself." />
            </div>
            <p className="mt-3 text-xs text-dim">Webhook URL: <Code className="break-words">{data.publicUrl.replace(/\/+$/, "")}/api/github/webhook</Code></p>
          </Card>
        </Rise>

        <Rise i={3}>
          <Card title="Login" icon={KeyRound}>
            <div className="divide-y divide-line">
              <Check ok={data.discordLogin} label="Discord login (DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET)" hint={<>Redirect URL in the Discord developer portal: <Code className="break-words">{data.publicUrl.replace(/\/+$/, "")}/auth/callback</Code></>} />
              <Check ok={me.config.ownersFromEnv > 0} label={`OWNER_IDS (${me.config.ownersFromEnv} set)`} hint="Discord IDs that are always owners, even if removed from the team by mistake." />
            </div>
          </Card>
        </Rise>

        <Rise i={4} className="lg:col-span-2">
          <Card title="Secrets live in .env on the VPS" icon={Plug}>
            <p className="text-sm text-dim">
              Tokens never pass through this page. Put them in <Code>.env</Code> in the panel folder on the VPS
              {" "}(DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, OWNER_IDS, GITHUB_TOKEN, GITHUB_WEBHOOK_SECRET), then restart the panel
              {" "}by running <Code>.\restart.ps1</Code> in the panel folder.
            </p>
          </Card>
        </Rise>
      </div>
    </>
  );
}
