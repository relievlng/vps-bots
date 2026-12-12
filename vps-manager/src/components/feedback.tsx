// Toasts and confirmation dialogs, available anywhere through useToast() / useConfirm().
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, XCircle } from "lucide-react";
import { Button, Input, Modal, cx } from "./ui";

type ToastKind = "success" | "error" | "info";
interface ToastItem { id: number; kind: ToastKind; text: ReactNode }
interface ConfirmOptions { title: string; body?: ReactNode; confirmLabel?: string; danger?: boolean; typeToConfirm?: string }

const Ctx = createContext<{
  toast: (kind: ToastKind, text: ReactNode) => void;
  confirm: (o: ConfirmOptions) => Promise<boolean>;
} | null>(null);

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [dialog, setDialog] = useState<ConfirmOptions | null>(null);
  const [typed, setTyped] = useState("");
  const resolver = useRef<(v: boolean) => void>(undefined);
  const seq = useRef(0);

  const toast = useCallback((kind: ToastKind, text: ReactNode) => {
    const id = ++seq.current;
    setToasts((t) => [...t, { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === "error" ? 7000 : 4000);
  }, []);

  const confirm = useCallback((o: ConfirmOptions) => {
    setTyped("");
    setDialog(o);
    return new Promise<boolean>((resolve) => (resolver.current = resolve));
  }, []);

  const close = (v: boolean) => {
    resolver.current?.(v);
    setDialog(null);
  };

  const icons = { success: CheckCircle2, error: XCircle, info: Info };
  return (
    <Ctx.Provider value={{ toast, confirm }}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[360px] max-w-[calc(100vw-2rem)] flex-col gap-2">
        {toasts.map((t) => {
          const Icon = icons[t.kind];
          return (
            <div key={t.id} className="toast-in pointer-events-auto flex items-start gap-3 rounded-xl border border-line-2 bg-panel-2 p-3.5 text-sm shadow-[0_16px_40px_-12px_rgba(0,0,0,0.8)]">
              <Icon className={cx("mt-0.5 size-4 shrink-0", t.kind === "success" && "text-[#4ade80]", t.kind === "error" && "text-[#f87171]", t.kind === "info" && "text-accent-2")} />
              <div className="min-w-0 flex-1">{t.text}</div>
            </div>
          );
        })}
      </div>
      <Modal open={!!dialog} onClose={() => close(false)} title={dialog?.title} size="sm"
        footer={<>
          <Button variant="ghost" onClick={() => close(false)}>Cancel</Button>
          <Button variant={dialog?.danger ? "danger" : "primary"} disabled={!!dialog?.typeToConfirm && typed !== dialog.typeToConfirm} onClick={() => close(true)}>
            {dialog?.confirmLabel || "Confirm"}
          </Button>
        </>}>
        <div className="flex gap-3">
          {dialog?.danger && <AlertTriangle className="mt-0.5 size-5 shrink-0 text-[#fbbf24]" />}
          <div className="min-w-0 flex-1 space-y-3 text-sm text-dim">
            {dialog?.body}
            {dialog?.typeToConfirm && (
              <div>
                <p className="mb-1.5">Type <b className="text-fg">{dialog.typeToConfirm}</b> to confirm.</p>
                <Input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} />
              </div>
            )}
          </div>
        </div>
      </Modal>
    </Ctx.Provider>
  );
}

export function useToast() {
  const c = useContext(Ctx);
  if (!c) throw new Error("FeedbackProvider missing");
  return c.toast;
}

export function useConfirm() {
  const c = useContext(Ctx);
  if (!c) throw new Error("FeedbackProvider missing");
  return c.confirm;
}
