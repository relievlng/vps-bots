// Types and small pieces shared by the subscription pages.
import type { ReactNode } from "react";
import { Infinity as InfinityIcon } from "lucide-react";
import { useApi } from "../../lib/api";
import { ago, date } from "../../lib/format";
import { Badge, cx, type Tone } from "../../components/ui";

export interface Product {
  id: string; name: string; description: string | null; bot_id: string | null; key_prefix: string; active: number;
  created_at: number; active_subs?: number; plan_count?: number;
}
export interface Plan {
  id: number; product_id: string; name: string; price_cents: number; currency: string;
  period: "month" | "year" | "lifetime" | "custom"; duration_days: number; features: string | null; active: number; created_at: number;
}
export interface Customer {
  id: number; name: string; email: string | null; discord_id: string | null; notes: string | null; created_at: number;
  active_subs?: number; paid_cents?: number;
}
export interface SubRow {
  id: number; customer_id: number | null; product_id: string; plan_id: number | null; status: string; guild_id: string | null;
  starts_at: number; expires_at: number | null; auto_renew: number; price_cents: number | null; currency: string | null;
  notes: string | null; created_at: number; updated_at: number; cancelled_at: number | null; is_active?: number;
  product_name: string; plan_name: string | null; period?: string | null; customer_name?: string | null; customer_discord?: string | null;
  customer_email?: string | null;
}
export interface Payment {
  id: number; subscription_id: number | null; customer_id: number | null; product_id: string | null; amount_cents: number;
  currency: string; method: string | null; reference: string | null; note: string | null; paid_at: number; created_by: string | null;
  customer_name?: string | null; product_name?: string | null;
}
export interface LicenseKey {
  code: string; product_id: string; plan_id: number | null; duration_days: number; status: "unused" | "redeemed" | "revoked";
  note: string | null; created_by: string | null; created_at: number; redeemed_at: number | null; redeemed_by: string | null;
  redeemed_guild: string | null; subscription_id: number | null; product_name?: string; plan_name?: string | null;
}

export const STATUS_TONE: Record<string, Tone> = {
  active: "ok", trial: "info", past_due: "warn", cancelled: "neutral", expired: "bad",
  unused: "accent", redeemed: "ok", revoked: "bad",
};
export const STATUS_LABEL: Record<string, string> = {
  active: "Active", trial: "Trial", past_due: "Past due", cancelled: "Cancelled", expired: "Expired",
  unused: "Unused", redeemed: "Redeemed", revoked: "Revoked",
};

export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={STATUS_TONE[status] || "neutral"} dot>{STATUS_LABEL[status] || status}</Badge>;
}

/** "in 5 days" with the date underneath, or Lifetime. */
export function Expires({ at }: { at: number | null }) {
  if (at == null) {
    return <span className="inline-flex items-center gap-1 text-accent-2"><InfinityIcon className="size-3.5" />Lifetime</span>;
  }
  const past = at < Date.now();
  const soon = !past && at - Date.now() < 7 * 86400_000;
  return (
    <div className="leading-tight">
      <div className={past ? "text-bad" : soon ? "text-warn" : ""}>{ago(at)}</div>
      <div className="text-xs text-faint">{date(at)}</div>
    </div>
  );
}

export function lengthText(days: number | null | undefined): string {
  if (days == null) return "—";
  if (days <= 0) return "Lifetime";
  if (days % 365 === 0) return `${days / 365} year${days > 365 ? "s" : ""}`;
  if (days % 30 === 0) return `${days / 30} month${days > 30 ? "s" : ""}`;
  return `${days} day${days === 1 ? "" : "s"}`;
}

export const PERIOD_LABEL: Record<string, string> = { month: "/ month", year: "/ year", lifetime: "once", custom: "" };

export function centsToInput(cents: number | null | undefined): string {
  return cents == null ? "" : (cents / 100).toFixed(2).replace(/\.00$/, "");
}

export function parseFeatures(f: string | null): string[] {
  if (!f) return [];
  try {
    const v = JSON.parse(f);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return f.split("\n").filter(Boolean);
  }
}

export function useProducts() {
  return useApi<{ products: Product[]; plans: Plan[] }>("/products");
}

/** Quick-pick buttons for a number of days. */
export function DayPicker({ value, onChange, options = [7, 30, 90, 365, 0] }: { value: number; onChange: (d: number) => void; options?: number[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((d) => (
        <button key={d} type="button" onClick={() => onChange(d)}
          className={cx("rounded-full border px-3 py-1 text-xs font-medium transition-colors",
            value === d ? "border-accent bg-accent/15 text-fg" : "border-line-2 bg-white/[0.03] text-dim hover:border-white/20 hover:text-fg")}>
          {d === 0 ? "Lifetime" : lengthText(d)}
        </button>
      ))}
    </div>
  );
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[12.5px] text-faint">{label}</div>
      <div className="mt-1 min-w-0 break-words text-sm">{children}</div>
    </div>
  );
}

/**
 * One tile or card of a row or list: it rises in a moment after the one before it (i = its place, from 0) and fills
 * its grid cell. The delay has to be an inline style: a class can't override the delay that rise-in sets.
 */
export function Rise({ i, children, className }: { i: number; children: ReactNode; className?: string }) {
  return <div className={cx("rise-in grid grid-cols-1", className)} style={{ animationDelay: `${i * 45}ms` }}>{children}</div>;
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
