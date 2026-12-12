// Start / Stop / Restart / Update buttons for a bot, with confirmation and the live job console.
import { useState } from "react";
import { CloudDownload, Play, RotateCw, Square } from "lucide-react";
import { post } from "../lib/api";
import { useCan, useOverview, type Bot } from "../lib/session";
import { useConfirm, useToast } from "./feedback";
import { JobConsole } from "./JobConsole";
import { Button } from "./ui";

const LABEL: Record<string, string> = { start: "Start", stop: "Stop", restart: "Restart", update: "Update" };

/** quiet: don't open the output window (the live console already shows it), only report failures. */
export function useBotJob(onFinished?: () => void, { quiet = false }: { quiet?: boolean } = {}) {
  const toast = useToast();
  const overview = useOverview();
  const [job, setJob] = useState<{ id: string; title: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function run(bot: Pick<Bot, "id" | "name">, action: string, extra: Record<string, unknown> = {}, path?: string, title?: string) {
    setBusy(action);
    try {
      const { job: j } = await post<{ job: { id: string } }>(path || `/bots/${bot.id}/actions/${action}`, extra);
      if (!quiet) setJob({ id: j.id, title: title || `${LABEL[action] || action} · ${bot.name}` });
      overview.reload();
    } catch (e: any) {
      toast("error", e.message);
    } finally {
      setBusy(null);
    }
  }

  const console = (
    <JobConsole jobId={job?.id ?? null} title={job?.title || ""} onClose={() => setJob(null)}
      onDone={(j) => {
        overview.reload();
        onFinished?.();
        if (j.status === "success") toast("success", `${job?.title}: done`);
      }} />
  );
  return { run, busy, console, openJob: (id: string, title: string) => setJob({ id, title }) };
}

export function BotActionButtons({ bot, size = "md", onFinished, showUpdate = true, quiet = false }: { bot: Bot; size?: "sm" | "md"; onFinished?: () => void; showUpdate?: boolean; quiet?: boolean }) {
  const canAct = useCan("admin");
  const confirm = useConfirm();
  const { run, busy, console } = useBotJob(onFinished, { quiet });
  if (!canAct) return null;
  const running = bot.state === "running" || bot.state === "partial";
  const jobRunning = !!bot.job;
  const has = (a: string) => bot.actions.includes(a);
  const service = bot.kind === "service";

  async function act(action: string) {
    if (action === "stop" && !(await confirm({
      title: `Stop ${bot.name}?`, danger: true, confirmLabel: "Stop",
      body: <>It stays stopped, also after the VPS restarts, until you start it again here.{service && " Players on the server are disconnected."}</>,
    }))) return;
    if (action === "restart" && service && !(await confirm({ title: `Restart ${bot.name}?`, danger: true, confirmLabel: "Restart", body: "Everyone on the server is disconnected while it restarts." }))) return;
    if (action === "update") {
      const n = bot.git?.behind ?? 0;
      if (!(await confirm({
        title: `Update ${bot.name}?`, confirmLabel: "Update",
        body: <>Pulls {n ? <b className="text-fg">{n} new commit{n === 1 ? "" : "s"}</b> : "the latest code"} from <b className="text-fg">{bot.git?.repo || "GitHub"}</b> ({bot.git?.wantBranch}){running && !service ? " and restarts it so the new code runs" : ""}.</>,
      }))) return;
    }
    run(bot, action);
  }

  return (
    <>
      {has("start") && !running && <Button size={size} variant="success" icon={Play} loading={busy === "start"} disabled={jobRunning} onClick={() => act("start")}>Start</Button>}
      {has("restart") && running && <Button size={size} icon={RotateCw} loading={busy === "restart"} disabled={jobRunning} onClick={() => act("restart")}>Restart</Button>}
      {has("stop") && running && <Button size={size} variant="danger" icon={Square} loading={busy === "stop"} disabled={jobRunning} onClick={() => act("stop")}>Stop</Button>}
      {showUpdate && has("update") && bot.git?.isRepo && (
        <Button size={size} variant={bot.git.behind ? "primary" : "secondary"} icon={CloudDownload} loading={busy === "update"} disabled={jobRunning} onClick={() => act("update")}>
          Update{bot.git.behind ? ` (${bot.git.behind})` : ""}
        </Button>
      )}
      {console}
    </>
  );
}
