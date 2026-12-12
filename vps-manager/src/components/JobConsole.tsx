// Live output of a start / stop / restart / update / link while it runs on the VPS.
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { api } from "../lib/api";
import { duration } from "../lib/format";
import { Button, Modal, cx } from "./ui";

interface JobDetail {
  id: string; action: string; status: string; error: string | null; result: any;
  startedAt: number; finishedAt: number | null; output: string[]; outputFrom: number; outputLength: number;
}

export function JobConsole({ jobId, title, onClose, onDone }: { jobId: string | null; title: string; onClose: () => void; onDone?: (job: JobDetail) => void }) {
  const [lines, setLines] = useState<string[]>([]);
  const [job, setJob] = useState<JobDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    if (!jobId) return;
    setLines([]);
    setJob(null);
    setError(null);
    let since = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const { job: j } = await api<{ job: JobDetail }>(`/jobs/${jobId}?since=${since}`);
        if (stopped) return;
        if (j.output.length) setLines((l) => [...l, ...j.output]);
        since = j.outputLength;
        setJob(j);
        if (j.status === "running" || j.status === "queued") timer = setTimeout(tick, 1000);
        else doneRef.current?.(j);
      } catch (e: any) {
        if (stopped) return;
        setError(e.message);
        timer = setTimeout(tick, 3000);
      }
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [jobId]);

  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const running = !job || job.status === "running" || job.status === "queued";
  return (
    <Modal open={!!jobId} onClose={onClose} title={title} size="lg"
      footer={<Button variant={running ? "ghost" : "primary"} onClick={onClose}>{running ? "Hide (keeps running)" : "Close"}</Button>}>
      <div className="mb-3 flex items-center gap-2 text-sm">
        {running ? <Loader2 className="size-4 animate-spin text-info" /> : job?.status === "success" ? <CheckCircle2 className="size-4 text-ok" /> : <XCircle className="size-4 text-bad" />}
        <span className={cx("font-medium", job?.status === "failed" && "text-bad", job?.status === "success" && "text-ok")}>
          {running ? "Running on the VPS…" : job?.status === "success" ? "Done" : "Failed"}
        </span>
        {job && <span className="text-dim">· {duration((job.finishedAt || Date.now()) - job.startedAt)}</span>}
      </div>
      <pre ref={box} className="h-80 overflow-auto rounded-lg border border-line bg-bg p-3 font-mono text-[12px] leading-5 text-fg/85 whitespace-pre-wrap break-words">
        {lines.length ? lines.join("\n") : running ? "Waiting for output…" : "(no output)"}
      </pre>
      {job?.error && <p className="mt-3 text-sm text-bad">{job.error}</p>}
      {error && running && <p className="mt-3 text-xs text-warn">Lost contact for a moment: {error}. Retrying…</p>}
    </Modal>
  );
}
